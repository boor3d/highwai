import { AgentEvent } from '../harness/types';
import { RouteDecision } from '../router';
import {
  badge, bold, chip, clip, codeCell, compactNumbers, dark, dim, faint, hair, italic, laneName, light, mid, proseWidth, rule, shade, text, vlen, white, width,
} from './theme';

const INDENT = 2;

/**
 * Streams assistant prose as it arrives: word-wrapped to the content width, indented,
 * with markdown drawn in greyscale (bold, `code` cells, headings, lists, quotes, fenced code).
 * It holds back only the word in progress, so text still appears word by word.
 */
class TextFlow {
  private col = 0;
  private hang = INDENT;
  private word = '';
  private pendingSpace = false;
  private lead = 0;
  private lineStart = true;
  private kind: 'p' | 'h' | 'li' | 'quote' = 'p';
  private boldOn = false;
  private codeOn = false;
  private fence = false;
  private swallowToEol = false;
  private fenceLine = '';
  /** Rows of a table still arriving; drawn once it is complete, so the columns line up. */
  private table: string[] = [];
  private tableLine: string | undefined;

  constructor(private out: (s: string) => void) {}

  begin() {
    this.col = 0;
    this.hang = INDENT;
    this.word = '';
    this.pendingSpace = false;
    this.lead = 0;
    this.lineStart = true;
    this.kind = 'p';
    this.boldOn = this.codeOn = this.fence = this.swallowToEol = false;
    this.fenceLine = '';
    this.table = [];
    this.tableLine = undefined;
  }

  feed(s: string) {
    for (const ch of s) this.char(ch);
  }

  /** Flush whatever is held back; the caller decides about the newline. */
  end() {
    if (this.tableLine !== undefined) this.table.push(this.tableLine);
    this.tableLine = undefined;
    this.drawTable(false);
    if (this.fence) {
      // A pending "```" closes the block itself; only draw the bottom edge if it is still open.
      if (this.fenceLine) this.fenceRow(this.fenceLine);
      if (this.fence) this.out(`${' '.repeat(INDENT)}${dark('╰─')}`);
      this.fence = false;
      this.fenceLine = '';
      return;
    }
    this.flushWord();
  }

  private char(ch: string) {
    if (this.fence) {
      if (ch === '\n') {
        if (this.swallowToEol) this.swallowToEol = false;
        else this.fenceRow(this.fenceLine);
        this.fenceLine = '';
      } else if (!this.swallowToEol) this.fenceLine += ch;
      return;
    }
    if (this.tableLine !== undefined) {
      if (ch === '\n') {
        this.table.push(this.tableLine);
        this.tableLine = undefined;
      } else this.tableLine += ch;
      return;
    }
    if (ch === '|' && this.lineStart && !this.word) {
      this.tableLine = ch;
      return;
    }
    if (this.table.length) this.drawTable(true);
    // Keep "[the docs](https://…)" in one piece until it can be read as a link.
    if (ch === ' ' && !this.lineStart && /\[[^\]`]{1,60}$/.test(this.word)) {
      this.word += ch;
      return;
    }
    if (ch === '\n') {
      this.flushWord();
      if (this.fence) return; // the newline closed a ``` opener line
      this.newline();
      return;
    }
    if (ch === ' ' || ch === '\t') {
      this.flushWord();
      if (this.fence) {
        this.swallowToEol = true; // e.g. "```ts title": ignore the rest of the opener line
        return;
      }
      if (this.lineStart) this.lead += ch === '\t' ? 2 : 1;
      else this.pendingSpace = true;
      return;
    }
    this.word += ch;
  }

  private newline() {
    this.out('\n');
    this.col = 0;
    this.lineStart = true;
    this.kind = 'p';
    this.boldOn = this.codeOn = false;
    this.pendingSpace = false;
    this.lead = 0;
  }

  private startRow(prefix: string) {
    const pad = ' '.repeat(INDENT + Math.min(this.lead, 12));
    this.out(pad + prefix);
    this.col = pad.length + vlen(prefix);
    this.hang = this.col;
    this.lineStart = false;
  }

  private fenceRow(line: string) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      this.out(`${' '.repeat(INDENT)}${dark('╰─')}\n`);
      this.fence = false;
      this.lineStart = true;
      this.col = 0;
      return;
    }
    this.out(`${' '.repeat(INDENT)}${dark('│')} ${light(line.replace(/\t/g, '  '))}\n`);
  }

  private flushWord() {
    if (!this.word) return;
    const w = this.word;
    this.word = '';

    if (this.lineStart) {
      if (w.startsWith('```')) {
        const lang = w.slice(3);
        this.out(`${' '.repeat(INDENT)}${dark('╭─')}${lang ? ' ' + dim(lang) : ''}\n`);
        this.fence = true;
        this.fenceLine = '';
        return;
      }
      if (/^#{1,6}$/.test(w)) {
        this.kind = 'h';
        this.startRow('');
        return;
      }
      if (w === '-' || w === '*' || w === '+') {
        this.kind = 'li';
        this.startRow(`${mid('▪')} `);
        return;
      }
      if (/^\d+[.)]$/.test(w)) {
        this.kind = 'li';
        this.startRow(`${mid(w)} `);
        return;
      }
      if (w === '>') {
        this.kind = 'quote';
        this.startRow(`${dark('▏')} `);
        return;
      }
      this.startRow('');
    }
    this.emit(w);
  }

  private drawTable(nl: boolean) {
    const rows = this.table.map((l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => links(c.trim()).replace(/\\\|/g, '|').replace(/\*\*|`/g, '')));
    this.table = [];
    if (!rows.length) return;
    const isRule = (r: string[]) => r.every((c) => /^:?-+:?$/.test(c));
    const body = rows.filter((r) => !isRule(r));
    const n = Math.max(...body.map((r) => r.length), 1);
    const w = Array.from({ length: n }, (_, i) => Math.max(1, ...body.map((r) => vlen(r[i] ?? ''))));
    // Too wide: take from the widest column until it fits, and wrap inside the cells.
    const room = width() - INDENT - 1 - 3 * (n - 1);
    while (w.reduce((a, b) => a + b, 0) > room && Math.max(...w) > 8) w[w.indexOf(Math.max(...w))]--;
    const pad = ' '.repeat(INDENT);
    const out: string[] = [];
    body.forEach((r, k) => {
      const cells = w.map((cw, i) => wrapCell(r[i] ?? '', cw));
      const high = Math.max(...cells.map((c) => c.length));
      for (let y = 0; y < high; y++) {
        out.push(pad + cells.map((c, i) => (k === 0 ? (s: string) => bold(white(s)) : i === 0 ? white : text)((c[y] ?? '').padEnd(w[i]))).join('   ').trimEnd());
      }
      if (k === 0 || (high > 1 && k < body.length - 1)) out.push(pad + (k === 0 ? dark : hair)(w.map((cw) => rule(cw)).join('───')));
    });
    this.out(out.join('\n') + (nl ? '\n' : ''));
  }

  private emit(src: string) {
    const raw = links(src);
    const codeBefore = this.codeOn;
    const segs: { s: string; code: boolean; bold: boolean }[] = [];
    let i = 0;
    while (i < raw.length) {
      if (!this.codeOn && raw.startsWith('**', i)) {
        this.boldOn = !this.boldOn;
        i += 2;
        continue;
      }
      if (raw[i] === '`') {
        this.codeOn = !this.codeOn;
        i++;
        continue;
      }
      const last = segs[segs.length - 1];
      if (last && last.code === this.codeOn && last.bold === this.boldOn) last.s += raw[i];
      else segs.push({ s: raw[i], code: this.codeOn, bold: this.boldOn });
      i++;
    }
    const vis = segs.reduce((n, sg) => n + [...sg.s].length, 0);
    if (!vis) return;

    const space = this.pendingSpace && this.col > this.hang ? 1 : 0;
    if (this.col + space + vis > proseWidth() - 1 && this.col > this.hang) {
      this.out('\n' + ' '.repeat(this.hang - (this.kind === 'quote' ? 2 : 0)) + (this.kind === 'quote' ? `${dark('▏')} ` : ''));
      this.col = this.hang;
    } else if (space) {
      this.out(codeBefore ? codeCell(' ') : ' ');
      this.col += 1;
    }
    this.pendingSpace = false;

    for (const sg of segs) {
      const s = sg.s;
      if (sg.code) this.out(codeCell(s));
      else if (sg.bold || this.kind === 'h') this.out(bold(white(s)));
      else if (this.kind === 'quote') this.out(mid(s));
      else this.out(text(s));
    }
    this.col += vis;
  }
}

/** "[app.ts](src/app.ts:12)" → the path; "[docs](https://…)" → "docs (https://…)". */
const links = (s: string) =>
  s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t: string, u: string) => (t === u ? u : /^https?:/.test(u) ? `${t} (${u})` : u.replace(/:\d+$/, '').endsWith(t.replace(/`/g, '').replace(/:\d+$/, '')) ? u : t));

function wrapCell(s: string, w: number): string[] {
  const out: string[] = [];
  let line = '';
  for (let word of s.split(/\s+/)) {
    while (word.length > w) {
      if (line) out.push(line);
      line = '';
      out.push(word.slice(0, w));
      word = word.slice(w);
    }
    if (line && line.length + 1 + word.length > w) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  out.push(line);
  return out;
}

/** A scanner bar that sweeps back and forth, with a trail fading through the greys. */
function scannerFrame(i: number): string {
  const N = 14;
  const period = 2 * N - 2;
  const p = i % period;
  const pos = p < N ? p : period - p;
  const dir = p < N ? 1 : -1;
  let s = '';
  for (let j = 0; j < N; j++) {
    const behind = (pos - j) * dir; // >0 means j is in the trail
    if (j === pos) s += shade(255)('█');
    else if (behind > 0 && behind <= 4) s += shade(252 - behind * 4)(['▓', '▒', '░', '░'][behind - 1]);
    else s += hair('·');
  }
  return s;
}

const mmss = (ms: number) => {
  const t = Math.floor(ms / 1000);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};

/** Draws AgentEvents as the highwAI HUD. */
export class Renderer {
  private atLineStart = true;
  private writes = 0;
  private lastBlock = '';
  private lastKind: 'text' | 'tool' | 'note' | '' = '';
  private textBlocks = new Map<string, string>();
  private tools = new Map<string, { title: string; shown: boolean; finished: boolean; rowAt: number }>();
  private thinking = new Set<string>();
  private flow = new TextFlow((s) => this.write(s));
  private inText = false;
  private spinTimer?: NodeJS.Timeout;
  private spinDrawn = false;
  private spinStart = 0;
  private spinLabel = '';

  constructor(private out: NodeJS.WriteStream, private live: boolean) {}

  write(s: string) {
    if (!s) return;
    this.clearSpinner();
    this.out.write(s);
    this.writes++;
    this.atLineStart = s.endsWith('\n');
  }

  line(s = '') {
    this.newline();
    this.write(s + '\n');
  }

  newline() {
    if (!this.atLineStart) this.write('\n');
  }

  private closeText() {
    if (this.inText) {
      this.flow.end();
      this.inText = false;
    }
  }

  private startBlock(id: string, kind: 'text' | 'tool' | 'note') {
    if (this.lastBlock === id) return;
    this.closeText();
    this.newline();
    if (this.lastKind && !(kind === 'tool' && this.lastKind === 'tool')) this.write('\n');
    this.lastBlock = id;
    this.lastKind = kind;
  }

  reset() {
    this.closeText();
    this.lastBlock = '';
    this.lastKind = '';
    this.textBlocks.clear();
    this.tools.clear();
    this.thinking.clear();
  }

  // ---- scanner

  startSpinner(label: string) {
    if (!this.live) return;
    this.spinLabel = label;
    this.spinStart = Date.now();
    clearInterval(this.spinTimer);
    let i = 0;
    this.spinTimer = setInterval(() => {
      if (!this.atLineStart) return;
      const elapsed = Date.now() - this.spinStart;
      this.out.write(`\r\x1b[2K  ${scannerFrame(i++)}  ${white(this.spinLabel)}  ${dim(mmss(elapsed))}  ${faint('esc to abort')}`);
      this.spinDrawn = true;
    }, 60);
  }

  setSpinnerLabel(label: string) {
    this.spinLabel = label;
  }

  stopSpinner() {
    clearInterval(this.spinTimer);
    this.spinTimer = undefined;
    this.clearSpinner();
  }

  private clearSpinner() {
    if (this.spinDrawn) {
      this.out.write('\r\x1b[2K');
      this.spinDrawn = false;
    }
  }

  // ---- turn chrome

  header(d: RouteDecision) {
    // A lane shortcut ("code") is named; a plain model already shows in the badge.
    const lane = d.route.id !== d.route.model ? `${dim('lane')} ${white(d.route.id)} ${faint('·')} ` : '';
    const left = `  ${badge(laneName(d.route))}  ${lane}${light(d.plain ?? d.reason)} `;
    const fill = width() - vlen(left);
    this.line(left + (fill > 2 ? hair(rule(fill)) : ''));
    this.lastKind = 'note';
    this.lastBlock = 'header';
  }

  footer(usage: string | undefined, ms: number, hint?: string) {
    this.closeText();
    this.newline();
    const bits = [`${dim('▸ arrived')} ${light((ms / 1000).toFixed(1) + 's')}`];
    if (usage) bits.push(dim(compactNumbers(usage)));
    if (hint) bits.push(hint);
    this.write(`\n  ${bits.join(`  ${faint('│')}  `)}\n`);
  }

  // ---- events

  event(e: AgentEvent) {
    switch (e.kind) {
      case 'text': {
        const before = this.textBlocks.get(e.id) ?? '';
        const full = e.append ? before + e.text : e.text;
        this.textBlocks.set(e.id, full);
        let delta = full.startsWith(before) ? full.slice(before.length) : full;
        if (!full.startsWith(before)) this.lastBlock = '';
        if (!delta) return;
        if (this.lastBlock !== e.id) {
          this.startBlock(e.id, 'text');
          this.flow.begin();
          this.inText = true;
          delta = delta.replace(/^\n+/, '');
        }
        this.flow.feed(delta);
        break;
      }
      case 'thinking':
        if (this.thinking.has(e.id)) return;
        this.thinking.add(e.id);
        this.startBlock('th:' + e.id, 'note');
        this.write(`  ${dim(italic('◌ thinking'))}\n`);
        break;
      case 'tool': {
        let t = this.tools.get(e.id);
        if (!t) {
          t = { title: e.title, shown: false, finished: false, rowAt: -1 };
          this.tools.set(e.id, t);
        }
        if (e.title) t.title = e.title;
        if (!t.shown) {
          this.startBlock('tool:' + e.id, 'tool');
          this.toolRow(t, e.status);
          t.shown = true;
        } else if (e.status !== 'running' && !t.finished && this.live && t.rowAt === this.writes) {
          // Nothing printed since this row: redraw it in place with its final state.
          this.clearSpinner();
          this.out.write('\x1b[1A\r\x1b[2K');
          this.toolRow(t, e.status);
        }
        if (e.status !== 'running' && !t.finished) {
          t.finished = true;
          this.toolResult(e.output ?? '', e.status === 'error', /^(Read|Grep|Glob|Search)\b/.test(t.title));
        }
        break;
      }
      case 'error': {
        this.startBlock('err' + Math.random(), 'note');
        if (e.text === 'Stopped.') {
          this.write(`  ${chip('■ STOPPED')}\n`);
          break;
        }
        const [first, ...rest] = e.text.split('\n');
        this.write(`  ${badge('✕ ERROR')} ${light(first)}\n`);
        rest.filter((l) => l.trim()).slice(0, 8).forEach((l) => this.write(`    ${dim(clip(l, width() - 6))}\n`));
        break;
      }
      case 'notice':
        this.startBlock('notice' + Math.random(), 'note');
        this.write(`  ${white('↻')} ${light(clip(e.text, width() - 6))}\n`);
        break;
      case 'done':
        break;
    }
  }

  private toolRow(t: { title: string; rowAt: number }, status: 'running' | 'done' | 'error') {
    const mark = status === 'error' ? bold(white('✕')) : status === 'done' ? white('●') : dim('○');
    const first = t.title.split('\n')[0] + (t.title.includes('\n') ? ' …' : '');
    const room = width() - 6;
    let label: string;
    if (first.startsWith('$ ')) label = `${dim('$')} ${light(clip(first.slice(2), room - 2))}`;
    else {
      const sp = first.indexOf(' ');
      label = sp > 0 ? `${white(first.slice(0, sp))} ${light(clip(first.slice(sp + 1), room - sp - 1))}` : white(clip(first, room));
    }
    this.write(`  ${mark} ${label}\n`);
    t.rowAt = this.writes;
  }

  private toolResult(output: string, isError: boolean, countOnly: boolean) {
    const lines = output.replace(/\s+$/, '').split('\n');
    if (!output.trim()) {
      if (isError) this.write(`    ${dark('╰─')} ${light('failed')}\n`);
      return;
    }
    if (countOnly && !isError) {
      this.write(`    ${dark('╰─')} ${dim(`${lines.length} line${lines.length === 1 ? '' : 's'}`)}\n`);
      return;
    }
    const paint = isError ? light : dim;
    const shown = lines.slice(0, 3);
    shown.forEach((l, i) => this.write(`    ${i === 0 ? dark('╰─') : '  '} ${paint(clip(l, width() - 8))}\n`));
    if (lines.length > shown.length) this.write(`       ${faint(`+${lines.length - shown.length} more line${lines.length - shown.length === 1 ? "" : "s"}`)}\n`);
  }
}
