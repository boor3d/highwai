/** Routing decisions in plain words: the one-line reason in a turn header, and the data behind /why. */
import type { Candidate, Decided, Engine } from './engine';
import { EFFORTS, ModelInfo, pickId } from './models';
import { NEED_LABEL, Need, NEEDS, Needs, Reading } from './rubric';

/** "gpt-6.3-astra" → "6.3 Astra", "opus" → "Opus". */
export const shortName = (m: Pick<ModelInfo, 'id'>) =>
  m.id
    .replace(/^gpt-/, '')
    .split('-')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

const times = (x: number) => `${x < 10 ? x.toFixed(1).replace(/\.0$/, '') : Math.round(x)}×`;

/** "Hard, high-stakes coding task", "Quick task". */
export function taskPhrase(n: Needs): string {
  const adj: string[] = [];
  if (n.reasoning >= 0.67) adj.push('hard');
  if (n.risk >= 0.66) adj.push('high-stakes');
  if (n.vague >= 0.9) adj.push('open-ended');
  const coding = n.coding >= 0.5;
  const visual = n.visual >= 0.5;
  if (!adj.length && n.agentic >= 0.66 && (coding || visual)) adj.push('multi-step');
  const noun = coding && visual ? 'visual coding task' : coding ? 'coding task' : visual ? 'visual task' : n.agentic >= 0.5 ? 'multi-step task' : 'task';
  if (!adj.length && noun === 'task') adj.push(n.speed >= 0.66 ? 'quick' : 'general');
  const s = `${adj.join(', ')}${adj.length ? ' ' : ''}${noun}`;
  return s[0].toUpperCase() + s.slice(1);
}

/** One short sentence on why this option: what kind of task it is, then what decided it. */
export function plainReason(c: Candidate, reading: Reading, cands: Candidate[], o: { over?: Candidate; tryingOver?: Candidate; effortPinned?: boolean } = {}): string {
  const task = taskPhrase(reading.needs);
  const tail = `${o.effortPinned ? ' · effort set by you' : ''}${reading.source === 'ai' || reading.task ? '' : ' · guessed from keywords'}`;
  if (o.tryingOver) return `${task} · trying this one to learn: close to ${shortName(o.tryingOver.info)} ${o.tryingOver.effort}`;
  if (o.over) {
    const x = times(o.over.cost! / c.cost!);
    const than = o.over.key === c.key ? `${o.over.effort} effort` : shortName(o.over.info);
    return `${task} · good enough, with ${x} less usage than ${than}${tail}`;
  }
  const bestFit = cands.filter((x) => !x.overCap).sort((a, b) => b.util - a.util)[0];
  if (bestFit && bestFit.key !== c.key && !o.effortPinned) return `${task} · your feedback favors it over ${shortName(bestFit.info)}${tail}`;
  return `${task} · best fit${tail}`;
}

export interface WhyOption {
  harness: string;
  name: string;
  /** "6.3 Astra". */
  short: string;
  effort: string;
  /** 0–100. */
  fit: number;
  /** What your feedback adds, in the same points. */
  learned: number;
  /** Seconds to the first answer. */
  wait?: number;
  /** Plan usage against the chosen option's. */
  usage?: number;
  chosen: boolean;
}

export interface Why {
  plain: string;
  task?: string;
  readBy: string;
  needs: { key: Need; label: string; level: number }[];
  options: WhyOption[];
  /** Short sentences under the table. */
  notes: string[];
}

/** The fit enters the learned score × 4, so this turns a learned amount back into points. */
const POINTS = 100 / 4;

export function whyData(dec: Decided | undefined, e: Engine, max = 5): Why | undefined {
  if (!dec?.reading || !dec.cands) return undefined;
  const rd = dec.reading;
  const r = dec.d.route;
  const ckey = `${pickId({ harness: r.harness, id: r.model })}@${r.effort ?? ''}`;
  const mine = dec.cands.find((c) => c.ckey === ckey);
  const shown = dec.cands.filter((c) => !c.overCap).slice(0, max);
  for (const c of [dec.over, mine]) if (c && !shown.includes(c)) shown.push(c);
  const notes: string[] = [];
  if (mine) {
    const ladder = dec.cands.filter((c) => c.key === mine.key).sort((a, b) => EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort));
    const up = ladder[ladder.indexOf(mine) + 1];
    if (up && !up.overCap) {
      const gain = Math.max(0, (up.quality - mine.quality) * 100);
      const slower = mine.wait && up.wait ? up.wait / mine.wait : undefined;
      notes.push(`One level higher (${up.effort}) would add ${gain < 0.05 ? 'nothing' : `${gain.toFixed(1)} points of quality`}${slower && slower >= 1.3 ? ` for ${times(slower)} the wait` : ''}.`);
    }
  }
  if (dec.d.how === 'learned' && !dec.effortPin && e.s.goodEnough > 0) {
    const allow = e.allowance(rd) * 100;
    if (dec.over && mine) notes.unshift(`Good enough: ${((dec.over.util - mine.util) * 100).toFixed(1)} points behind ${shortName(dec.over.info)} ${dec.over.effort}. Easy, low-stakes work may give up ${allow.toFixed(allow % 1 ? 1 : 0)} to save usage.`);
    else if (allow <= 0) notes.push(rd.source !== 'ai' && !rd.task ? 'Best fit only: read by keywords, so no quality is traded for usage.' : 'Best fit only: no quality is traded for usage on this kind of task.');
  }
  return {
    plain: dec.d.plain ?? dec.d.reason,
    task: rd.task,
    readBy: rd.source === 'ai' ? `read by ${e.s.classifierModel}` : rd.task ? 'recognised, no reading needed' : 'read by keywords',
    needs: NEEDS.map((key) => ({ key, label: NEED_LABEL[key], level: Math.round((rd.needs[key] ?? 0) * 3) })),
    options: shown.map((c) => ({
      harness: c.info.harness,
      name: c.info.id,
      short: shortName(c.info),
      effort: c.effort,
      fit: c.util * 100,
      learned: c.learned * POINTS,
      wait: c.wait,
      usage: c.cost && mine?.cost ? c.cost / mine.cost : undefined,
      chosen: c === mine,
    })),
    notes,
  };
}
