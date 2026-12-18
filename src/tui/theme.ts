/**
 * highwAI terminal theme: monochrome HUD. Greyscale only (xterm-256 232–255),
 * contrast does the work color would. Harnesses are told apart by glyph:
 * ◆ Claude Code, ◇ Codex.
 */
import { Route } from '../router';

export const color = !!process.stdout.isTTY && !process.env.NO_COLOR;

const wrap = (open: string, close: string) => (s: string) => (color ? `\x1b[${open}m${s}\x1b[${close}m` : s);
const grey = (n: number) => wrap(`38;5;${n}`, '39');

export const white = grey(255);
export const text = grey(252); // body copy
export const light = grey(250);
export const mid = grey(248);
export const dim = grey(245);
export const faint = grey(243); // the quietest grey text may use: 4.6:1 on black
// Ornaments only (rules, rails, empty bar cells), never words.
export const dark = grey(239);
export const hair = grey(236);
export const bold = wrap('1', '22');
export const italic = wrap('3', '23');
export const shade = (n: number) => grey(Math.max(232, Math.min(255, Math.round(n))));

/** Solid white chip with black text: the "lane sign". */
export const badge = (s: string) => (color ? `\x1b[48;5;255m\x1b[38;5;232m\x1b[1m ${s} \x1b[22m\x1b[39m\x1b[49m` : `[${s}]`);
/** Dark chip, for secondary labels. */
export const chip = (s: string) => (color ? `\x1b[48;5;236m\x1b[38;5;250m ${s} \x1b[39m\x1b[49m` : `[${s}]`);
/** Inline `code`: light text on a dark grey cell. */
export const codeCell = (s: string) => (color ? `\x1b[48;5;236m\x1b[38;5;255m${s}\x1b[39m\x1b[49m` : `\`${s}\``);

export const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
export const vlen = (s: string) => [...visible(s)].length;
export const cols = () => process.stdout.columns || 100;
/** Content width: the full terminal, capped so long lines stay readable. */
export const width = () => Math.max(40, Math.min(cols(), 112));
export const clip = (s: string, n: number) => {
  const chars = [...visible(s)];
  return chars.length > n ? chars.slice(0, Math.max(0, n - 1)).join('') + '…' : s;
};
export const spaced = (s: string) => s.toUpperCase().split('').join(' ');

export const glyph = (harness: string) => (harness === 'claude' ? '◆' : '◇');
export const laneName = (r: Pick<Route, 'harness' | 'model' | 'effort'>) =>
  `${glyph(r.harness)} ${r.harness.toUpperCase()}${r.model ? ' · ' + r.model : ''}${r.effort ? ' · ' + r.effort : ''}`;

/** `77299 in · 234 out` → `77.3k in · 234 out` */
export const compactNumbers = (s: string) =>
  s.replace(/\d{4,}/g, (n) => {
    const v = Number(n);
    return v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : (v / 1e3).toFixed(1) + 'k';
  });

/** Answers wrap a little narrower than the chrome: long lines are hard to follow back. */
export const proseWidth = () => Math.min(width(), 92);

/** Lane markings: the divider between turns. */
export const laneLine = (w = width()) => {
  const unit = '━━━   ';
  return dark(unit.repeat(Math.ceil(w / unit.length)).slice(0, w).trimEnd());
};

export const rule = (w: number, ch = '─') => ch.repeat(Math.max(0, w));

// Block letters, two pixel rows per text row, drawn twice as wide for weight.
const LOGO_BASE = ['█ █ █ █▀▀ █ █ █   █ ▄▀▄ █', '█▀█ █ █ ▄ █▀█ █ █ █ █▀█ █', '█ █ █ █▄█ █ █ ▀▄▀▄▀ █ █ █'];
const AI_COLUMN = 20; // where "AI" starts in LOGO_BASE

/** "HIGHW" fades from dark to light grey; "AI" is pure white. */
export function logo(): string[] {
  return LOGO_BASE.map((row) =>
    [...row]
      .map((ch, i) => {
        const cell = ch + ch;
        if (ch === ' ') return cell;
        if (i >= AI_COLUMN) return bold(white(cell));
        return shade(239 + (i / AI_COLUMN) * 12)(cell);
      })
      .join(''),
  );
}
export const LOGO_WIDTH = LOGO_BASE[0].length * 2;
