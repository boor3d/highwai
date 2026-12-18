#!/usr/bin/env node
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { createHash } from 'crypto';
import { Writable } from 'stream';
import { Conversation } from './conversation';
import { Compare, defaultSettings, defaultStateDir, Engine, Settings, splitPick } from './engine';
import { allModels, EFFORTS, findModel, normEffort, pickId } from './models';
import { locate } from './harness/locate';
import { AgentEvent, RunHandle } from './harness/types';
import { Route } from './router';
import { aaKey, credentialsPath, refreshAa, saveAaKey } from './aa';
import { benchmarkNote, learnedSummary, modelTable, statsLines, whyLines } from './tui/learnviews';
import { Renderer } from './tui/render';
import {
  badge, bold, chip, clip, color, cols, dark, dim, faint, glyph, laneLine, laneName, light, logo, LOGO_WIDTH, mid, rule, spaced, vlen, white, width,
} from './tui/theme';

const VERSION: string = require('../package.json').version;
const fail = (s: string) => (color ? `\x1b[1m\x1b[38;5;255m✕\x1b[22m ${s}\x1b[39m` : `✕ ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- config + saved chats

const configDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'highwai');
const configPath = path.join(configDir, 'config.json');
const stateDir = path.join(defaultStateDir(), 'chats');

function loadSettings(): Settings {
  const s = defaultSettings();
  if (!fs.existsSync(configPath)) return s;
  try {
    const user = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return { ...s, ...user };
  } catch (e: any) {
    console.error(fail(`Could not read ${configPath}: ${e.message}`));
    process.exit(2);
  }
}

/** "auto", a lane id, or any model ("terra", "gpt-6.2-sol", "haiku") as a pick the engine understands. */
/** A typed pick: "terra", "opus:max", "auto@high", "visual", "codex:gpt-6.1-terra". */
function toPick(arg: string, s: Settings): string | undefined {
  const e = /^(.+?)[:@]([a-z-]+)$/i.exec(arg.trim());
  const effort = e ? normEffort(e[2]) : undefined;
  if (effort) {
    const base = toPick(e![1], s);
    return base ? withEffort(base, effort) : undefined;
  }
  const a = arg.trim();
  if (a === 'auto' || s.routes.some((x) => x.id === a)) return a;
  if (/^(claude|codex):.+/.test(a)) return a;
  const m = findModel(a);
  return m ? pickId(m) : undefined;
}

/** Set or clear the effort on a pick: withEffort("auto", "high") → "auto@high". */
const withEffort = (pick: string, effort?: string) => {
  const base = splitPick(pick).pick;
  return effort ? `${base}@${effort}` : base;
};

function writeDefaultConfig(): boolean {
  if (fs.existsSync(configPath)) return false;
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(defaultSettings(), null, 2) + '\n');
  return true;
}

const chatFile = (cwd: string) => path.join(stateDir, createHash('sha1').update(cwd).digest('hex').slice(0, 16) + '.json');

function saveChat(cwd: string, convo: Conversation) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(chatFile(cwd), JSON.stringify({ cwd, savedAt: new Date().toISOString(), ...convo }));
  } catch {
    /* saving is best effort */
  }
}

function loadChat(cwd: string): Conversation | undefined {
  try {
    return Conversation.fromJSON(JSON.parse(fs.readFileSync(chatFile(cwd), 'utf8')));
  } catch {
    return undefined;
  }
}

/** Read a line without echoing it (for keys); shows a dot per character. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      resolve(buf);
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') return done();
        if (c === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (c === '\u007f' || c === '\b') {
          if (buf) {
            buf = buf.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (c >= ' ') {
          buf += c;
          process.stdout.write('•');
        }
      }
    };
    stdin.on('data', onData);
  });
}

const shortPath = (p: string) => (p.startsWith(os.homedir()) ? '~' + p.slice(os.homedir().length) : p);
const laneLabel = (r: Route) => `${badge(laneName(r))}`;

// ---------------------------------------------------------------- one turn

async function runOne(
  text: string,
  routeId: string,
  convo: Conversation,
  engine: Engine,
  cwd: string,
  r: Renderer,
  opts: { onHandle?: (h: RunHandle | undefined) => void; rateHint?: boolean } = {},
): Promise<boolean> {
  const t0 = Date.now();
  r.reset();
  r.startSpinner('ROUTING');
  const dec = await engine.decide(text, routeId, convo, cwd, { onAi: () => r.setSpinnerLabel('READING TASK') });
  r.stopSpinner();
  r.header(dec.d);
  r.startSpinner('IN TRANSIT');
  let usage: string | undefined;
  const turn = engine.runTurn(dec, convo, cwd, (e) => {
    if (e.kind === 'done') usage = e.usage;
    r.event(e);
  });
  opts.onHandle?.(turn.handle);
  const { failed, aborted } = await turn.finished;
  opts.onHandle?.(undefined);
  r.stopSpinner();
  const hint = opts.rateHint && dec.rec && !aborted ? `${light('+')} ${dim('good')}  ${light('−')} ${dim('bad')}` : undefined;
  r.footer(usage, Date.now() - t0, hint);
  saveChat(cwd, convo);
  return !failed;
}

/**
 * /compare: the best option and the strongest other model answer the same prompt at once,
 * read-only. The first streams live; the second is held until the first finishes.
 */
async function runCompareOne(
  text: string,
  routeId: string,
  convo: Conversation,
  engine: Engine,
  cwd: string,
  r: Renderer,
  opts: { onHandle?: (h: RunHandle | undefined) => void } = {},
): Promise<Compare | undefined> {
  const t0 = Date.now();
  r.reset();
  r.startSpinner('ROUTING');
  const dec = await engine.decide(text, routeId, convo, cwd, { onAi: () => r.setSpinnerLabel('READING TASK'), noExplore: true });
  r.stopSpinner();
  const ch = engine.s.routingMode === 'adaptive' ? engine.challenger(dec) : undefined;
  if (!ch) {
    r.line(fail(engine.s.routingMode === 'adaptive' ? 'No other model to compare with.' : '/compare needs adaptive mode (/mode adaptive).'));
    return undefined;
  }
  r.header({ ...dec.d, plain: `Answer 1 · ${dec.d.plain ?? dec.d.reason}` });
  r.startSpinner('IN TRANSIT');
  const held: AgentEvent[] = [];
  let liveB = false;
  let aDone = false;
  let bDone = false;
  let bMs = 0;
  let usageB: string | undefined;
  const footerB = () => r.footer(usageB, bMs || Date.now() - t0);
  const showB = () => {
    if (liveB) return;
    r.reset();
    r.line();
    r.header({ route: ch.route, prompt: dec.d.prompt, reason: 'strongest other model', plain: 'Answer 2 · the strongest other model', how: 'learned' });
    liveB = true;
    held.splice(0).forEach((e) => r.event(e));
    if (bDone) footerB();
    else r.startSpinner('IN TRANSIT');
  };
  const run = engine.runCompare(
    dec,
    ch,
    convo,
    cwd,
    (e) => {
      r.event(e);
      if (e.kind === 'done' && !aDone) {
        aDone = true;
        r.stopSpinner();
        r.footer(e.usage, Date.now() - t0);
        showB();
      }
    },
    (e) => {
      if (e.kind === 'done') {
        bDone = true;
        bMs = Date.now() - t0;
        usageB = e.usage;
      }
      if (!liveB) return void held.push(e);
      r.event(e);
      if (e.kind === 'done') {
        r.stopSpinner();
        footerB();
      }
    },
  );
  opts.onHandle?.(run.handle);
  const cmp = await run.finished;
  opts.onHandle?.(undefined);
  r.stopSpinner();
  showB();
  saveChat(cwd, convo);
  if (cmp.aborted) return undefined;
  r.line();
  r.line(`  ${mid(spaced('which was better?'))}   ${white('1')} ${light(laneName(cmp.a.route))}   ${white('2')} ${light(laneName(cmp.b.route))}`);
  r.line(`  ${dim('Press 1 or 2, or = for a tie. The chat continues on the one you pick.')}`);
  r.line(`  ${dim('Neither changed any files, so ask it to apply its changes.')}`);
  return cmp;
}

// ---------------------------------------------------------------- boot screen

function link(h: 'claude' | 'codex', s: Settings): string {
  try {
    locate(h, h === 'claude' ? s.claudePath : s.codexPath);
    return `${white(glyph(h))} ${light(h)} ${dim('online')}`;
  } catch {
    return `${white('✕')} ${light(h)} ${mid('not found')}`;
  }
}

async function boot(s: Settings, engine: Engine, cwd: string, convo: Conversation, resumed: boolean) {
  const animate = color && !process.env.HIGHWAI_NO_ANIM;
  const out = async (line: string, ms: number) => {
    process.stdout.write(line + '\n');
    if (animate) await sleep(ms);
  };

  await out('', 0);
  for (const l of logo()) await out('  ' + l, 45);
  await out(`  ${mid(spaced('adaptive model routing'))}   ${dark('v' + VERSION)}`, 30);
  await out('', 0);

  const W = Math.max(LOGO_WIDTH, Math.min(width() - 2, 78));
  const top = (t: string) => `  ${dark('┌─')} ${mid(t)} ${dark(rule(W - vlen(t) - 5) + '┐')}`;
  const sep = (t: string) => `  ${dark('├─')} ${mid(t)} ${dark(rule(W - vlen(t) - 5) + '┤')}`;
  const bottom = (t: string) => `  ${dark('└' + rule(W - vlen(t) - 5))} ${dim(t)} ${dark('─┘')}`;
  const row = (c: string) => {
    const content = vlen(c) > W - 4 ? clip(c, W - 4) : c;
    return `  ${dark('│')}  ${content}${' '.repeat(Math.max(0, W - 4 - vlen(content)))}${dark('│')}`;
  };
  const key = (k: string) => dim(k.padEnd(6));

  const idW = Math.max(...s.routes.map((r) => r.id.length), 4) + 2;
  const laneW = Math.max(...s.routes.map((r) => vlen(laneName(r)))) + 2;
  const lines = [
    top(spaced('sys')),
    row(`${key('dir')} ${light(shortPath(cwd))}`),
    row(`${key('mode')} ${white(s.routingMode.toUpperCase())}  ${s.routingMode === 'adaptive' ? `${dim(`${allModels().length} models · rubric by ${s.rubric === 'ai' ? s.classifierModel : 'keywords'} ·`)} ${learnedSummary(engine)}` : dim(s.routingMode === 'ai' ? `classifier · ${s.classifierModel}` : 'keyword lanes')}`),
    ...(s.routingMode === 'adaptive' ? [row(`${key('bench')} ${benchmarkNote(engine)}`)] : []),
    row(`${key('link')} ${link('claude', s)}   ${link('codex', s)}`),
    row(`${key('chat')} ${resumed ? light(`resumed · ${convo.turns.length / 2} turns`) : dim('new')}`),
    sep(spaced(s.routingMode === 'adaptive' ? 'shortcuts' : 'lanes')),
    ...s.routes.map((r, i) =>
      row(`${white(r.id.padEnd(idW))}${light(laneName(r).padEnd(laneW))}${dim(i === 0 ? 'default' : r.label)}`),
    ),
    bottom('/help  ·  /why  ·  /models  ·  + − rate  ·  esc aborts'),
  ];
  for (const l of lines) await out(l, 14);
  await out('', 0);
}

// ---------------------------------------------------------------- interactive

const COMMANDS: Record<string, string> = {
  '/help': 'this list',
  '/new': 'start a new chat; both harnesses forget it',
  '/route': '/route <lane|model|auto>[:effort]  pin every prompt to one lane or model, e.g. /route opus:max',
  '/effort': '/effort <low|medium|high|xhigh|max|auto>  pin the effort, whichever model runs',
  '/compare': '/compare <prompt>  the best option and the strongest other model answer side by side (read-only); you pick',
  '/routes': 'list lanes',
  '/models': 'every Claude and Codex model, with its benchmark profile',
  '/mode': '/mode <adaptive|rules|ai>  how auto picks a lane',
  '/why': 'why the last prompt took its lane',
  '/stats': 'what highwAI has learned so far',
  '/config': 'config file path (created with defaults if missing)',
  '/exit': 'quit',
};

/** Output stream for readline that can be muted, so keys typed during a run don't scribble on it. */
class GatedOutput extends Writable {
  muted = false;
  isTTY = true;
  get columns() {
    return process.stdout.columns;
  }
  get rows() {
    return process.stdout.rows;
  }
  _write(chunk: any, _enc: BufferEncoding, cb: (e?: Error | null) => void) {
    if (!this.muted) process.stdout.write(chunk);
    cb();
  }
}

async function interactive(s: Settings, engine: Engine, cwd: string, opts: { cont: boolean; pinned: string; initial?: string }) {
  const loaded = opts.cont ? loadChat(cwd) : undefined;
  let convo = loaded ?? new Conversation();
  let pinned = opts.pinned;
  const r = new Renderer(process.stdout, true);
  await boot(s, engine, cwd, convo, !!loaded && convo.turns.length > 0);

  const gate = new GatedOutput();
  process.stdout.on('resize', () => gate.emit('resize'));
  const completer = (line: string): [string[], string] => {
    const pool = line.startsWith('/')
      ? Object.keys(COMMANDS)
      : line.startsWith('@')
        ? ['@claude', '@codex', ...s.routes.map((x) => '@' + x.id), ...allModels().map((m) => '@' + m.id)]
        : line.startsWith('/route ')
          ? ['auto', ...s.routes.map((x) => x.id), ...allModels().map((m) => m.id)].map((x) => '/route ' + x)
          : [];
    if (line.startsWith('/route ')) return [pool.filter((c) => c.startsWith(line)).map((c) => c.slice(7)), line.slice(7)];
    const word = line.split(/\s/)[0];
    if (line.includes(' ') || !pool.length) return [[], line];
    return [pool.filter((c) => c.startsWith(word)).map((c) => c + ' '), word];
  };
  const rl = readline.createInterface({ input: process.stdin, output: gate, terminal: true, historySize: 500, completer, prompt: '' });
  readline.emitKeypressEvents(process.stdin, rl);

  let busy = false;
  let submitted = false;
  let closed = false;
  let handle: RunHandle | undefined;
  const queue: string[] = [];
  let lastCtrlC = 0;
  let pasteBuf: string[] = [];
  let pasteTimer: NodeJS.Timeout | undefined;
  let continuing = false;

  const PROMPT = `${dark('│')} ${bold(white('❯'))} `;
  const CONT = `${dark('│')} ${dim('·')} `;

  const frameTop = () => {
    const pr = engine.resolvePick(pinned);
    const eff = splitPick(pinned).effort;
    const base = !pr ? `AUTO · ${s.routingMode.toUpperCase()}` : s.routes.some((x) => x.id === pr.id) ? `LANE ${pr.id.toUpperCase()}` : `MODEL ${pr.model.toUpperCase()}`;
    const label = eff ? `${base} · EFFORT ${eff.toUpperCase()}` : base;
    const W = width();
    return dark('┌' + rule(W - vlen(label) - 4)) + ' ' + mid(label) + ' ' + dark('─');
  };
  const frameBottom = (content: string) => `${dark('└─')} ${clip(content, width() - 4)}`;
  /** Writes into the reserved row under the prompt without moving the cursor. */
  const underPrompt = (content: string) => process.stdout.write(`\x1b7\x1b[1B\r\x1b[2K${frameBottom(content)}\x1b8`);

  const showPrompt = (p = PROMPT, withFrame = true) => {
    submitted = false;
    if (withFrame) process.stdout.write(frameTop() + '\n');
    rl.setPrompt(p);
    process.stdout.write('\n\x1b[1A'); // reserve the row below for the frame's bottom edge
    rl.prompt();
    drawPreview();
  };

  const drawPreview = () => {
    if (busy || submitted || closed || !process.stdout.isTTY) return;
    const line = rl.line ?? '';
    // Only while the input fits on one row; otherwise the next row belongs to the input.
    if (vlen(PROMPT) + line.length >= cols() - 1) return;
    let content: string;
    const pr = engine.resolvePick(pinned);
    if (pr && !(line.trim() && !line.startsWith('/') && !pr.effort && s.routingMode === 'adaptive')) {
      content = `${chip(laneName(pr))} ${dim('pinned  ·  /route auto to unpin')}`;
    } else if (line.trim() && !line.startsWith('/')) {
      const d = engine.preview(line, pinned, convo, cwd);
      const ai = s.routingMode === 'ai' && d.how !== 'override';
      const reading = d.how === 'learned' && engine.reading(line, convo) ? faint('  · reading…') : '';
      content = `${dim('→')} ${chip(laneName(d.route))} ${dim(ai ? 'ai decides on send' : d.plain ?? d.reason)}${reading}`;
    } else if (line.startsWith('/')) {
      const hit = Object.entries(COMMANDS).find(([c]) => c.startsWith(line.split(' ')[0]));
      content = hit ? dim(hit[1]) : dim('unknown command');
    } else if (pendingCompare) {
      content = faint('1 or 2 picks the better answer  ·  = tie  ·  or just type on');
    } else if (convo.lastTurn && !convo.lastTurn.rated && !convo.lastTurn.aborted && canRate) {
      content = faint('type to route  ·  + / − rates the last reply  ·  /help');
    } else {
      content = faint('type to route  ·  @lane or @model forces one  ·  /models  ·  /help');
    }
    underPrompt(content);
  };

  /** Close the frame: the cursor is on the reserved row after Enter. */
  const closeFrame = () => process.stdout.write(`\r\x1b[2K${dark('└' + rule(width() - 1))}\n`);

  let lineBefore = '';
  let canRate = !!engine.learner;
  /** A /compare waiting for the user's pick. */
  let pendingCompare: Compare | undefined;
  process.stdin.prependListener('keypress', () => {
    lineBefore = rl.line ?? '';
  });
  process.stdin.on('keypress', (_s, key) => {
    if (busy && key?.name === 'escape') {
      handle?.cancel();
      return;
    }
    const typed = rl.line ?? '';
    // 1, 2 or = on an empty prompt right after a /compare picks the better answer.
    if (!busy && pendingCompare && lineBefore === '' && (typed === '1' || typed === '2' || typed === '=')) {
      const cmp = pendingCompare;
      pendingCompare = undefined;
      rl.write(null, { ctrl: true, name: 'u' });
      const which = typed === '1' ? 'a' : typed === '2' ? 'b' : 'tie';
      if (engine.resolveCompare(cmp, convo, which)) {
        saveChat(cwd, convo);
        const won = which === 'tie' ? undefined : which === 'a' ? cmp.a : cmp.b;
        underPrompt(
          won
            ? `${white('◆')} ${light(`picked ${laneName(won.route)}`)} ${dim('· the chat continues on it, and Auto learns from the comparison')}`
            : `${light('a tie')} ${dim('· nothing learned; the chat continues on 1')}`,
        );
        return;
      }
    }
    // + or − on an empty prompt rates the last reply instead of starting a prompt.
    if (!busy && canRate && lineBefore === '' && (typed === '+' || typed === '-') && convo.lastTurn && !convo.lastTurn.rated) {
      const good = typed === '+';
      rl.write(null, { ctrl: true, name: 'u' });
      if (engine.rate(convo, good)) {
        saveChat(cwd, convo);
        underPrompt(`${good ? white('▲') : white('▼')} ${light(good ? 'rated good' : 'rated bad')} ${dim(`· ${convo.lastTurn.rec.lane.replace(/^\w+:/, '')} learns from it`)}`);
        return;
      }
    }
    setImmediate(drawPreview);
    // Once typing pauses, start reading the prompt so the decision is ready on Enter.
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (busy || submitted) return;
      const p = engine.prefetch(rl.line ?? '', pinned, convo, cwd);
      if (p) {
        drawPreview();
        void p.then(() => setImmediate(drawPreview));
      }
    }, 650);
  });
  let prefetchTimer: NodeJS.Timeout | undefined;

  const help = () => {
    r.line();
    r.line(`  ${mid(spaced('commands'))}`);
    for (const [c, d] of Object.entries(COMMANDS)) r.line(`  ${white(c.padEnd(10))} ${dim(d)}`);
    r.line();
    r.line(`  ${mid(spaced('prefixes'))}`);
    r.line(`  ${white('@<lane>'.padEnd(10))} ${dim(`force a lane for one prompt: ${s.routes.map((x) => '@' + x.id).join(' ')} @claude @codex`)}`);
    r.line(`  ${white('@<model>'.padEnd(10))} ${dim('or any model: @terra @luna @haiku @gpt-6.2-sol … (see /models)')}`);
    r.line(`  ${white('\\'.padEnd(10))} ${dim('end a line with \\ to keep typing')}`);
    r.line();
    r.line(`  ${mid(spaced('keys'))}`);
    r.line(`  ${white('esc'.padEnd(10))} ${dim('abort the run in transit')}`);
    r.line(`  ${white('enter'.padEnd(10))} ${dim('while running: queue the next prompt')}`);
    r.line(`  ${white('tab'.padEnd(10))} ${dim('complete /commands and @lanes')}`);
    r.line();
  };

  const command = (input: string): boolean => {
    const [cmd, arg] = input.trim().split(/\s+/, 2);
    switch (cmd) {
      case '/help':
        help();
        return true;
      case '/new':
        convo = new Conversation();
        saveChat(cwd, convo);
        r.line(`  ${chip('NEW CHAT')} ${dim('both harnesses start fresh')}`);
        return true;
      case '/routes':
        r.line();
        s.routes.forEach((x, i) => r.line(`  ${white(x.id.padEnd(10))} ${light(laneName(x).padEnd(30))} ${dim(i === 0 ? 'default' : x.description ?? '')}`));
        r.line();
        return true;
      case '/models':
        modelTable(engine, pinned).forEach((l) => r.line(l));
        return true;
      case '/route': {
        const pick = arg ? toPick(arg, s) : pinned;
        // A new pick keeps a pinned effort unless it names its own.
        if (pick) pinned = splitPick(pick).effort ? pick : withEffort(pick, splitPick(pinned).effort);
        else r.line(fail(`No lane or model "${arg}". Lanes: auto, ${s.routes.map((x) => x.id).join(', ')}. Models: /models`));
        const pr = engine.resolvePick(pinned);
        const eff = splitPick(pinned).effort;
        r.line(`  ${dim(pr && !s.routes.some((x) => x.id === pr.id) ? 'model' : 'lane')} ${white(pr ? `${pr.id === pr.model ? '' : pr.id + ' · '}${laneName(pr)}` : 'auto')}${eff && !pr ? dim(' · effort ') + white(eff) : ''}`);
        return true;
      }
      case '/effort': {
        const eff = arg === 'auto' ? undefined : normEffort(arg);
        if (arg && arg !== 'auto' && !eff) r.line(fail(`No effort "${arg}". Use ${EFFORTS.join(', ')} or auto.`));
        else if (arg) pinned = withEffort(pinned, eff);
        const now = splitPick(pinned).effort;
        r.line(`  ${dim('effort')} ${white(now ?? 'auto')} ${dim(now ? '· /effort auto to let Auto choose' : `· Auto chooses, up to ${s.maxEffort}`)}`);
        return true;
      }
      case '/why':
        whyLines(engine.last, engine).forEach((l) => r.line(l));
        return true;
      case '/stats':
        statsLines(engine.stats(), engine).forEach((l) => r.line(l));
        return true;
      case '/mode':
        if (arg === 'rules' || arg === 'ai' || arg === 'adaptive') s.routingMode = arg;
        r.line(`  ${dim('mode')} ${white(s.routingMode.toUpperCase())}`);
        return true;
      case '/config':
        r.line(`  ${dim(writeDefaultConfig() ? 'created' : 'config')} ${light(configPath)}`);
        return true;
      case '/exit':
      case '/quit':
        rl.close();
        return true;
    }
    return false;
  };

  const submit = async (text: string) => {
    closeFrame();
    if (!text.trim()) return showPrompt();
    const cm = /^\/compare(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (cm && !cm[1]?.trim()) {
      r.line(fail('Give it a prompt: /compare <prompt>'));
      return showPrompt();
    }
    if (text.trim().startsWith('/') && !cm) {
      if (!command(text)) r.line(fail(`Unknown command ${text.trim().split(/\s/)[0]}. /help lists them.`));
      return closed ? undefined : showPrompt();
    }
    pendingCompare = undefined;
    busy = true;
    gate.muted = true;
    process.stdout.write('\n');
    try {
      if (cm) pendingCompare = await runCompareOne(cm[1], pinned, convo, engine, cwd, r, { onHandle: (h) => (handle = h) });
      else await runOne(text, pinned, convo, engine, cwd, r, { onHandle: (h) => (handle = h), rateHint: canRate });
    } catch (e: any) {
      r.line(fail(e?.message ?? String(e)));
    } finally {
      // Drop keys typed during the run (Enter-ed ones are already queued) before readline can redraw them.
      (rl as any).line = '';
      (rl as any).cursor = 0;
      busy = false;
      gate.muted = false;
      handle = undefined;
    }
    process.stdout.write('\n' + laneLine() + '\n\n');
    const next = queue.shift();
    if (next !== undefined) {
      process.stdout.write(`${frameTop()}\n${PROMPT}${next}\n`);
      submitted = true;
      return submit(next);
    }
    showPrompt();
  };

  rl.on('line', (line) => {
    if (busy) {
      // Enter during a run queues the prompt, like the Claude Code CLI.
      if (line.trim()) {
        queue.push(line);
        r.line(`  ${dim('⋯ queued')}  ${light(clip(line, width() - 14))}`);
      }
      return;
    }
    submitted = true;
    if (line.endsWith('\\')) {
      pasteBuf.push(line.slice(0, -1));
      continuing = true;
      process.stdout.write('\r\x1b[2K');
      return showPrompt(CONT, false);
    }
    // Lines that arrive together are a paste: join them into one prompt.
    pasteBuf.push(line);
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(() => {
      const text = pasteBuf.join('\n');
      pasteBuf = [];
      continuing = false;
      void submit(text);
    }, continuing ? 0 : 25);
  });

  rl.on('SIGINT', () => {
    if (busy) {
      handle?.cancel();
      return;
    }
    if (rl.line) {
      (rl as any).line = '';
      (rl as any).cursor = 0;
      (rl as any)._refreshLine?.();
      drawPreview();
      return;
    }
    if (Date.now() - lastCtrlC < 1500) return rl.close();
    lastCtrlC = Date.now();
    underPrompt(light('press ctrl+c again to exit'));
  });

  rl.on('close', () => {
    closed = true;
    handle?.cancel();
    process.stdout.write(`\r\x1b[2K\n  ${dim('▸ exit')} ${faint('· chat saved · highwai -c resumes it')}\n\n`);
    process.exit(0);
  });

  if (opts.initial) {
    process.stdout.write(`${frameTop()}\n${PROMPT}${opts.initial}\n`);
    submitted = true;
    await submit(opts.initial);
  } else {
    showPrompt();
  }
}

// ---------------------------------------------------------------- one-shot

async function printMode(s: Settings, engine: Engine, cwd: string, text: string, opts: { cont: boolean; pinned: string; json: boolean }) {
  const convo = (opts.cont && loadChat(cwd)) || new Conversation();
  let handle: RunHandle | undefined;
  process.on('SIGINT', () => (handle ? handle.cancel() : process.exit(130)));

  if (opts.json) {
    const dec = await engine.decide(text, opts.pinned, convo, cwd);
    const emit = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
    emit({ kind: 'route', route: dec.d.route, reason: dec.d.reason, plain: dec.d.plain, how: dec.d.how, decision: dec.rec?.id, needs: dec.reading?.needs, task: dec.reading?.task, ranked: dec.cands?.filter((c) => !c.overCap).slice(0, 5).map((c) => ({ model: c.key, effort: c.effort, fit: +c.util.toFixed(3), p: +c.p.toFixed(3) })) });
    const turn = engine.runTurn(dec, convo, cwd, emit);
    handle = turn.handle;
    const { failed } = await turn.finished;
    saveChat(cwd, convo);
    process.exit(failed ? 1 : 0);
  }

  if (process.stdout.isTTY) {
    const ok = await runOne(text, opts.pinned, convo, engine, cwd, new Renderer(process.stdout, true), { onHandle: (h) => (handle = h) });
    process.exit(ok ? 0 : 1);
  }

  // Piped: route line and progress to stderr, only the final reply to stdout.
  const dec = await engine.decide(text, opts.pinned, convo, cwd);
  const d = dec.d;
  process.stderr.write(`${d.route.harness} / ${d.route.model || 'default'}${d.route.effort ? ' · ' + d.route.effort : ''}: ${d.reason}\n`);
  const turn = engine.runTurn(dec, convo, cwd, (e) => {
    if (e.kind === 'error') process.stderr.write(`error: ${e.text}\n`);
    if (e.kind === 'notice') process.stderr.write(`${e.text}\n`);
  });
  handle = turn.handle;
  const { finalText, failed } = await turn.finished;
  saveChat(cwd, convo);
  if (finalText) process.stdout.write(finalText.endsWith('\n') ? finalText : finalText + '\n');
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------- args

const HELP = () => `
  ${bold(white('highwAI'))} ${dark('v' + VERSION)}   ${dim('one prompt line, two harnesses: each prompt takes the lane that fits')}

  ${mid(spaced('usage'))}
  ${white('highwai')}                      ${dim('interactive session')}
  ${white('highwai "prompt"')}             ${dim('interactive, starting with this prompt')}
  ${white('highwai -p "prompt"')}          ${dim('run once, print the reply, exit (piped stdin is appended)')}
  ${white('highwai --which "prompt"')}     ${dim('show the lane a prompt would take, without running it')}
  ${white('highwai config')}               ${dim('create/show the config file')}
  ${white('highwai stats')}                ${dim('what the router has learned')}
  ${white('highwai rate good|bad')}        ${dim('rate the last turn in this folder (for -p runs)')}
  ${white('highwai forget')}               ${dim('wipe everything learned (asks first; --yes to skip)')}

  ${mid(spaced('options'))}
  ${white('-p, --print')}           ${dim('one-shot mode')}
  ${white('-c, --continue')}        ${dim('continue the last chat in this folder')}
  ${white('-r, --route <lane|model>')} ${dim('pin a lane or any model, e.g. -r terra or -r opus:max (auto lets the router choose)')}
  ${white('-e, --effort <level>')}  ${dim('pin the effort: low, medium, high, xhigh, max (auto lets the router choose)')}
  ${white('    --adaptive')}        ${dim('learned routing (the default)')}
  ${white('    --rules / --ai')}    ${dim('keyword rules only / ask the AI every time')}
  ${white('    --json')}            ${dim('with -p: print events as JSON Lines')}
  ${white('-C, --cwd <dir>')}       ${dim('work in this folder (default: current)')}
  ${white('-v, --version')}
  ${white('-h, --help')}

  ${mid(spaced('prefixes'))}
  ${white('@claude  @codex  @<lane>  @<model>')}   ${dim('force a lane or model for one prompt, e.g. @terra, @opus:max')}
  ${white('!low  !medium  !high  !xhigh  !max')}  ${dim('anywhere in a prompt: that effort for this prompt')}
  ${white('"think harder"')}                     ${dim('rerun on the same model one effort up (and Auto learns from it)')}
  ${white('highwai models')}               ${dim('every model with its benchmark profile (--refresh to re-fetch)')}
  ${white('highwai aa-key')}               ${dim('set the Artificial Analysis API key for benchmark data')}

  ${dim('config')} ${light(configPath)}
`;

/**
 * Read piped stdin. With a prompt already given, stdin is optional: if nothing arrives
 * quickly, assume it is an idle pipe (an editor or CI runner) rather than wait forever.
 */
function readStdin(optional: boolean): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let got = false;
    const finish = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = optional ? setTimeout(() => !got && finish(), 150) : undefined;
    process.stdin.on('data', (c: Buffer) => {
      got = true;
      chunks.push(c);
    });
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const s = loadSettings();
  let print = false;
  let cont = false;
  let json = false;
  let which = false;
  let pinned = 'auto';
  let effortPin: string | undefined;
  let yes = false;
  let refresh = false;
  let clear = false;
  let cwd = process.cwd();
  const words: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      const v = argv[++i];
      if (v === undefined) {
        console.error(fail(`${a} needs a value`));
        process.exit(2);
      }
      return v;
    };
    switch (a) {
      case '-h':
      case '--help':
        console.log(HELP());
        return;
      case '-v':
      case '--version':
        console.log(VERSION);
        return;
      case '-p':
      case '--print':
        print = true;
        break;
      case '-c':
      case '--continue':
        cont = true;
        break;
      case '--json':
        json = true;
        break;
      case '--which':
        which = true;
        break;
      case '--ai':
        s.routingMode = 'ai';
        break;
      case '--rules':
        s.routingMode = 'rules';
        break;
      case '--adaptive':
        s.routingMode = 'adaptive';
        break;
      case '--yes':
      case '-y':
        yes = true;
        break;
      case '--refresh':
        refresh = true;
        break;
      case '--clear':
        clear = true;
        break;
      case '--keywords':
        s.rubric = 'keywords';
        break;
      case '-e':
      case '--effort': {
        const arg = need();
        const eff = arg === 'auto' ? undefined : normEffort(arg);
        if (arg !== 'auto' && !eff) {
          console.error(fail(`No effort "${arg}". Use ${EFFORTS.join(', ')} or auto.`));
          process.exit(2);
        }
        effortPin = eff;
        break;
      }
      case '-r':
      case '--route':
      {
        const arg = need();
        const pick = toPick(arg, s);
        if (!pick) {
          console.error(fail(`No lane or model "${arg}". Lanes: auto, ${s.routes.map((x) => x.id).join(', ')}. Models: ${allModels().map((m) => m.id).join(', ')}`));
          process.exit(2);
        }
        pinned = pick;
        break;
      }
      case '-C':
      case '--cwd':
        cwd = path.resolve(need());
        break;
      case '--':
        words.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      default:
        if (a.startsWith('-') && a.length > 1) {
          console.error(fail(`Unknown option ${a}. Try --help.`));
          process.exit(2);
        }
        words.push(a);
    }
  }

  if (effortPin) pinned = withEffort(pinned, effortPin);
  const engine = new Engine(s);

  if (words[0] === 'models' && words.length === 1) {
    if (refresh) {
      try {
        const data = await refreshAa(engine.stateDir);
        console.log(`  ${dim(`Fetched ${data.models.length} models from Artificial Analysis.`)}`);
      } catch (e: any) {
        console.error(fail(e.message));
      }
    }
    if (clear) {
      engine.clearUnavailable();
      console.log(`  ${dim('Auto may use every model again.')}`);
    }
    modelTable(engine, pinned).forEach((l) => console.log(l));
    return;
  }
  if (words[0] === 'aa-key' && words.length === 1) {
    if (clear) {
      saveAaKey('');
      console.log(`  ${dim('Removed the Artificial Analysis key.')}`);
      return;
    }
    if (!process.stdin.isTTY) {
      console.error(fail('Run `highwai aa-key` in a terminal, or set ARTIFICIAL_ANALYSIS_API_KEY.'));
      process.exit(2);
    }
    console.log(`  ${dim('Create a free key at')} ${light('https://artificialanalysis.ai/data-api')} ${dim('(Insights Platform → API keys).')}`);
    const key = await askHidden(`  Artificial Analysis API key${aaKey() ? ' (Enter keeps the current one)' : ''}: `);
    if (!key.trim()) {
      if (!aaKey()) return console.log(`  ${dim('No key saved.')}`);
    } else saveAaKey(key);
    console.log(`  ${dim(`Saved to ${shortPath(credentialsPath())} (only you can read it). Fetching benchmarks…`)}`);
    try {
      const data = await refreshAa(engine.stateDir);
      console.log(`  ${white('✓')} ${light(`${data.models.length} models`)} ${dim('· Auto now ranks models with Artificial Analysis data. See')} ${light('highwai models')}`);
    } catch (e: any) {
      console.error(fail(e.message));
      process.exit(1);
    }
    return;
  }
  if (words[0] === 'stats' && words.length === 1) {
    statsLines(engine.stats(), engine).forEach((l) => console.log(l));
    return;
  }
  if (words[0] === 'forget' && words.length === 1) {
    if (!engine.learner) return console.log('Learning is off; nothing to forget.');
    if (!yes) {
      if (!process.stdin.isTTY) {
        console.error(fail('Pass --yes to confirm when not in a terminal.'));
        process.exit(2);
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string>((res) => rl.question(`  Forget everything highwAI has learned about routing? This cannot be undone. [y/N] `, res));
      rl.close();
      if (!/^y(es)?$/i.test(answer.trim())) return console.log(`  ${dim('Kept.')}`);
    }
    engine.forget();
    console.log(`  ${dim('Forgot all routing history. Starting again from the benchmarks.')}`);
    return;
  }
  if (words[0] === 'rate' && words.length === 2) {
    const v = words[1].toLowerCase();
    const good = ['good', '+', 'up', 'yes', 'y'].includes(v) ? true : ['bad', '-', 'down', 'no', 'n'].includes(v) ? false : undefined;
    if (good === undefined) {
      console.error(fail('Usage: highwai rate good|bad'));
      process.exit(2);
    }
    const convo = loadChat(cwd);
    if (!convo?.lastTurn) {
      console.error(fail('No recent highwAI turn in this folder to rate.'));
      process.exit(1);
    }
    if (!engine.rate(convo, good)) {
      console.error(fail('That turn is already rated.'));
      process.exit(1);
    }
    saveChat(cwd, convo);
    console.log(`  ${good ? '▲ rated good' : '▼ rated bad'} ${dim(`· lane ${convo.lastTurn.rec.lane}`)}`);
    return;
  }

  if (words[0] === 'config' && words.length === 1) {
    console.log(writeDefaultConfig() ? `Created ${configPath} with the defaults. Edit it to change lanes.` : configPath);
    return;
  }

  let prompt = words.join(' ');
  if (print || json || (which && !prompt.trim())) {
    const piped = await readStdin(!!prompt.trim());
    if (piped.trim()) prompt = prompt ? `${prompt}\n\n${piped}` : piped;
  }

  if (which) {
    const convo = (cont && loadChat(cwd)) || new Conversation();
    const d = engine.preview(prompt, pinned, convo, cwd);
    if (!(s.routingMode === 'adaptive' && d.how === 'learned')) console.log(`${laneLabel(d.route)}  ${d.route.id !== d.route.model ? `${dim('lane')} ${white(d.route.id)} ${faint('·')} ` : ''}${mid(d.reason)}`);
    if (s.routingMode === 'adaptive' && d.how === 'learned') {
      const dec = await engine.decide(prompt, pinned, convo, cwd, { dryRun: true });
      console.log(`${laneLabel(dec.d.route)}  ${light(dec.d.plain ?? dec.d.reason)}`);
      whyLines(dec, engine).slice(3).forEach((l) => console.log(l));
      return;
    }
    return;
  }
  if (print || json) {
    if (!prompt.trim()) {
      console.error(fail('No prompt. Pass one as an argument or pipe it on stdin.'));
      process.exit(2);
    }
    return printMode(s, engine, cwd, prompt, { cont, pinned, json });
  }
  if (!process.stdin.isTTY) {
    console.error(fail('Interactive mode needs a terminal. Use -p for scripts.'));
    process.exit(2);
  }
  return interactive(s, engine, cwd, { cont, pinned, initial: prompt || undefined });
}

main().catch((e) => {
  console.error(fail(e?.stack ?? String(e)));
  process.exit(1);
});
