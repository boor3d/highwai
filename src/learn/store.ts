/**
 * The learner's memory. `events.jsonl` is an append-only log and the source of truth:
 * decisions (for stats and /why) and rewards (which carry their own feature vectors).
 * `model.json` is a snapshot plus the log offset it covers. Every process — CLI sessions
 * and the VS Code extension — replays new rewards from the log in file order, so they all
 * converge on the same model even when they write at the same time.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Vec } from './features';
import { LaneModel } from './model';
import { outcomeVec, V2_KEY } from './pairs';

export interface DecisionEvent {
  type: 'decision';
  id: string;
  ts: number;
  project: string;
  lane: string;
  how: string;
  ruleLane: string;
  autoLane: string;
  probs: Record<string, number>;
}

export interface RewardEvent {
  type: 'reward';
  ts: number;
  decision: string;
  lane: string;
  /** Lane identity: id + harness + model. Changing a lane's model starts its learning fresh. */
  key: string;
  x: Vec;
  good: boolean;
  weight: number;
  signal: string;
}

export type LearnEvent = DecisionEvent | RewardEvent;

const SNAPSHOT_EVERY = 25;
/** Raise when learning from the same log would give a different model: older snapshots are then rebuilt from it. */
const SNAPSHOT_VERSION = 2;

export class Store {
  readonly dir: string;
  readonly eventsPath: string;
  readonly modelPath: string;
  lanes = new Map<string, LaneModel>();
  private offset = 0;
  private sinceSnapshot = 0;

  constructor(dir: string) {
    this.dir = dir;
    this.eventsPath = path.join(dir, 'events.jsonl');
    this.modelPath = path.join(dir, 'model.json');
    fs.mkdirSync(dir, { recursive: true });
    this.loadSnapshot();
    this.sync();
  }

  lane(key: string): LaneModel {
    let m = this.lanes.get(key);
    if (!m) {
      m = new LaneModel();
      this.lanes.set(key, m);
    }
    return m;
  }

  append(ev: LearnEvent) {
    fs.appendFileSync(this.eventsPath, JSON.stringify(ev) + '\n');
  }

  /** Apply rewards appended since we last looked (ours and other processes'). */
  sync() {
    let fd: number;
    try {
      fd = fs.openSync(this.eventsPath, 'r');
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size < this.offset) {
        // The log was reset (forget): start over.
        this.lanes.clear();
        this.offset = 0;
      }
      if (size === this.offset) return;
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) return; // a half-written line: wait for the rest
      const chunk = buf.subarray(0, end + 1).toString('utf8');
      this.offset += end + 1;
      for (const line of chunk.split('\n')) {
        if (!line) continue;
        let ev: LearnEvent;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'reward') {
          this.lane(ev.key).update(ev.key === V2_KEY ? outcomeVec(ev.x, ev.signal) : ev.x, ev.good, ev.weight, ev.ts);
          this.sinceSnapshot++;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    if (this.sinceSnapshot >= SNAPSHOT_EVERY) this.snapshot();
  }

  snapshot() {
    const data = { version: SNAPSHOT_VERSION, offset: this.offset, lanes: Object.fromEntries([...this.lanes].map(([k, m]) => [k, m.toJSON()])) };
    const tmp = `${this.modelPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, this.modelPath);
      this.sinceSnapshot = 0;
    } catch {
      /* best effort */
    }
  }

  private loadSnapshot() {
    try {
      const data = JSON.parse(fs.readFileSync(this.modelPath, 'utf8'));
      if (data.version !== SNAPSHOT_VERSION) return;
      const size = fs.statSync(this.eventsPath).size;
      if (typeof data.offset !== 'number' || data.offset > size) return; // stale snapshot: replay from scratch
      for (const [k, v] of Object.entries(data.lanes ?? {})) this.lanes.set(k, LaneModel.fromJSON(v));
      this.offset = data.offset;
    } catch {
      /* no snapshot yet */
    }
  }

  readEvents(): LearnEvent[] {
    try {
      return fs
        .readFileSync(this.eventsPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return undefined;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Delete everything learned. */
  forget() {
    for (const f of [this.eventsPath, this.modelPath]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
    this.lanes.clear();
    this.offset = 0;
    this.sinceSnapshot = 0;
  }
}
