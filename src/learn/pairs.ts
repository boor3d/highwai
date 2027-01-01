/**
 * Matching a task to a model, and learning from how it went.
 *
 * The starting score is a rubric fit: how well the model's strengths (from benchmarks) cover
 * what the task needs (from the rubric reading). On top sits one shared model that learns
 * corrections per need: "this model / family / harness does better or worse than its
 * benchmarks say on visual work, for this user". Because those corrections are per need and
 * per family, a lesson carries over to similar tasks and to related models, including new ones.
 */
import { Caps } from '../capabilities';
import { Need, NEEDS, Needs } from '../rubric';
import { fnv1a, kindOf, Vec } from './features';

/** All v2 features live above this index, so they never collide with the old per-lane ones. */
export const V2_BASE = 3_000_000;
/** The one shared model's key in the store. */
export const V2_KEY = 'pairs-v2';

/**
 * The variances set how far one outcome moves the ranking. They are small enough that a single bad
 * rating shifts similar work by a few points, not past every other model: it takes a repeat to
 * settle it, and one unlucky turn in ten doesn't scramble the picks (test/routing-eval.js, noise).
 */
const BANDS: Record<string, [base: number, size: number, prior: [number, number]]> = {
  m: [V2_BASE + 100_000, 50_000, [0, 0.006]], // model
  nm: [V2_BASE + 200_000, 100_000, [0, 0.036]], // need × model
  nf: [V2_BASE + 300_000, 100_000, [0, 0.018]], // need × family
  nh: [V2_BASE + 400_000, 50_000, [0, 0.012]], // need × harness
  wf: [V2_BASE + 500_000, 1 << 19, [0, 0.06]], // word × family
  wh: [V2_BASE + 1_100_000, 1 << 19, [0, 0.03]], // word × harness
  kh: [V2_BASE + 1_700_000, 50_000, [0, 0.012]], // file kind × harness
  e: [V2_BASE + 1_800_000, 1_000, [0, 0.009]], // effort
  ne: [V2_BASE + 1_810_000, 50_000, [0, 0.03]], // need × effort
  fe: [V2_BASE + 1_870_000, 50_000, [0, 0.018]], // family × effort
  we: [V2_BASE + 1_950_000, 1 << 19, [0, 0.036]], // word × effort
};
const NAMED_V2: Record<string, [index: number, prior: [number, number]]> = {
  util: [V2_BASE + 1, [1, 0.02]],
  'prev:same': [V2_BASE + 2, [0.05, 0.02]],
  'prev:same&short': [V2_BASE + 3, [0.6, 0.03]],
  content: [V2_BASE + 4, [1.5, 1]],
};

/** Signals about how a turn went, as opposed to one option being preferred over another. */
const OUTCOMES = new Set(['rating', 'redo-elsewhere', 'aborted', 'error', 'negative-reply', 'positive-reply', 're-ask', 'moved-on']);

/**
 * What an outcome teaches from. Most turns go fine whichever model runs them, so "fine" says little
 * about the model that happened to run. The `content` feature stands for that: it starts out expecting
 * things to go well and learns how often they do for this user, which leaves the model's own features
 * to explain only what is out of the ordinary. Without it, every uneventful turn lifts whatever was
 * picked, and the ranking drifts away from the best fit. It is the same for every option, so ranking
 * ignores it.
 */
export function outcomeVec(x: Vec, signal: string): Vec {
  const effortOnly = x.every(([i]) => isEffortFeature(i));
  return OUTCOMES.has(signal) && !effortOnly ? [...x, [NAMED_V2.content[0], 1]] : x;
}

/** True for the effort features (e, ne, fe, we): what an effort-only lesson may touch. */
export function isEffortFeature(i: number): boolean {
  for (const band of ['e', 'ne', 'fe', 'we']) {
    const [base, size] = BANDS[band];
    if (i >= base && i < base + size) return true;
  }
  return false;
}

/**
 * How unsure a fit is because of where its numbers come from: a benchmark (±0.02), an estimate
 * tied to a measured intelligence score (±0.05), or a pure estimate (±0.08).
 */
export function estimateSd(weights: Fit['weights'], measured: readonly string[]): number {
  let v = 0;
  for (const [d, w] of Object.entries(weights)) {
    const sd = measured.includes(d) ? 0.02 : (d === 'coding' || d === 'agentic') && measured.includes('intelligence') ? 0.05 : 0.08;
    v += (w! * sd) ** 2;
  }
  return Math.sqrt(v);
}

export function v2Prior(i: number): [number, number] {
  for (const [idx, p] of Object.values(NAMED_V2)) if (idx === i) return p;
  for (const [base, size, p] of Object.values(BANDS)) if (i >= base && i < base + size) return p;
  return [0, 0.01];
}

function index(name: string): number {
  if (NAMED_V2[name]) return NAMED_V2[name][0];
  const band = name.slice(0, name.indexOf(':'));
  const b = BANDS[band];
  return b ? b[0] + (fnv1a(name) % b[1]) : V2_BASE + 50 + (fnv1a(name) % 40);
}

/** "gpt-6.3-astra" → "astra", "opus" → "opus". */
export const familyOf = (modelId: string) => modelId.toLowerCase().split('-').pop() ?? modelId;

export interface Fit {
  /** Quality-first match, 0–1. */
  util: number;
  /** How much each capability contributed. */
  parts: Partial<Record<keyof Caps, number>>;
  /** The quality part alone, before speed and usage. */
  quality: number;
  /** How much each capability's number moves the fit (its weight in it). */
  weights: Partial<Record<keyof Caps, number>>;
}

/** Speed always counts this much, so a higher effort has to buy real quality to win. */
export const PATIENCE = 0.05;
/** …plus up to this much more when the task says speed matters. */
export const SPEED_WEIGHT = 0.3;
/** Most a heavy variant can lose for using more of your plan: a tiebreaker, not a driver. */
export const USAGE_WEIGHT = 0.02;
/** How much less speed counts on fully multi-step work (the time to a first answer is a small part of a long run). */
export const MULTI_STEP_DISCOUNT = 0.6;
/** How much capability above the task's bar still counts. */
export const SURPLUS = 0.25;

/** How much less speed counts when a mistake can't be undone. */
export const STAKES_DISCOUNT = 0.5;

/** Stakes and open-endedness count only above ordinary work (level 1 of 3): level 2 → 0.5, level 3 → 1. */
const above = (v: number | undefined) => Math.max(0, Math.min(1, ((v ?? 0) - 1 / 3) * 1.5));
const stakes = (needs: Needs) => above(needs.risk);
const openEnded = (needs: Needs) => above(needs.vague);

/**
 * The capability level a task needs before more stops paying off fully: 0.55 easy, 0.92 at medium
 * difficulty, 1 hardest. High stakes raise it even when the work is easy; so, less, does having to
 * work out what is wanted.
 */
export const enoughFor = (needs: Needs) => 0.55 + 0.45 * Math.sqrt(Math.max(needs.reasoning, 0.6 * needs.agentic, 0.7 * stakes(needs), 0.5 * openEnded(needs)));

/**
 * Rubric fit. Each need asks for the matching capability; reasoning asks for intelligence and
 * is never zero, so a stronger model always helps a little. Speed counts 5%, plus up to 30%
 * more as far as the task says speed matters: quality comes first, but a slower, higher effort
 * has to earn its wait. Long multi-step work takes minutes either way, so there speed counts
 * up to 60% less, and up to half less again when a mistake can't be undone. `usage` (0–1, heaviest variant on its harness = 1) breaks near-ties toward
 * the lighter one.
 */
export function fit(needs: Needs, caps: Caps, usage = 0): Fit {
  const demand: [keyof Caps, number][] = [
    ['coding', needs.coding],
    ['agentic', needs.agentic],
    ['visual', needs.visual],
    ['intelligence', Math.max(0.25, needs.reasoning, 0.6 * stakes(needs), 0.4 * openEnded(needs))],
  ];
  const total = demand.reduce((a, [, w]) => a + w, 0);
  // Capability past what the task needs is worth less: an easy question gains little from the
  // strongest model, a hard one gains from all of it. The bar rises with difficulty.
  const bar = enoughFor(needs);
  const parts: Fit['parts'] = {};
  const weights: Fit['weights'] = {};
  let quality = 0;
  for (const [d, w] of demand) {
    weights[d] = (w / total) * (caps[d] > bar ? SURPLUS : 1);
    const c = (w * (Math.min(caps[d], bar) + SURPLUS * Math.max(0, caps[d] - bar))) / total;
    parts[d] = c;
    quality += c;
  }
  const ws = (PATIENCE + SPEED_WEIGHT * needs.speed) * (1 - MULTI_STEP_DISCOUNT * needs.agentic) * (1 - STAKES_DISCOUNT * stakes(needs));
  parts.speed = ws * caps.speed;
  for (const d of Object.keys(parts) as (keyof Caps)[]) if (d !== 'speed') parts[d]! *= 1 - ws;
  for (const d of Object.keys(weights) as (keyof Caps)[]) weights[d]! *= 1 - ws;
  weights.speed = ws;
  return { util: (1 - ws) * quality + ws * caps.speed - USAGE_WEIGHT * usage, parts, quality, weights };
}

export interface PairContext {
  words: string[];
  prevModel?: string;
  short: boolean;
}

/** Features for one (task, model at an effort) pair. */
export function pairFeatures(
  cand: { key: string; harness: string; model: string; effort: string },
  needs: Needs,
  util: number,
  ctx: PairContext,
): { vec: Vec; names: string[] } {
  const f: [string, number][] = [];
  const fam = familyOf(cand.model);
  f.push(['util', (util - 0.6) * 4]);
  f.push([`m:${cand.key}`, 1]);
  for (const n of NEEDS as readonly Need[]) {
    const v = needs[n] ?? 0; // chats saved before a need existed lack it
    if (v < 0.05) continue;
    f.push([`nm:${n}:${cand.key}`, v], [`nf:${n}:${fam}`, v], [`nh:${n}:${cand.harness}`, v]);
  }
  const ws = [...new Set(ctx.words)].slice(0, 32);
  const scale = ws.length ? 1 / Math.sqrt(ws.length) : 0;
  for (const w of ws) f.push([`wf:${w}:${fam}`, scale], [`wh:${w}:${cand.harness}`, scale]);
  for (const k of new Set(ws.map(kindOf).filter(Boolean))) f.push([`kh:${k}:${cand.harness}`, 0.5]);
  // Effort lessons: "low is too little for hard work", "this family needs xhigh", "'carefully' means more".
  const e = cand.effort;
  f.push([`e:${e}`, 1], [`fe:${fam}:${e}`, 1]);
  for (const n of NEEDS as readonly Need[]) if ((needs[n] ?? 0) >= 0.05) f.push([`ne:${n}:${e}`, needs[n]]);
  for (const w of ws) f.push([`we:${w}:${e}`, scale]);
  if (ctx.prevModel === cand.key) f.push(['prev:same', 1], ...(ctx.short ? ([['prev:same&short', 1]] as [string, number][]) : []));
  return { vec: f.map(([nm, v]) => [index(nm), v]), names: f.map(([nm]) => nm) };
}

/** Plain words for a learned feature, for /why. */
export function explainPair(name: string): string {
  const [band, a, b] = name.split(':');
  switch (band) {
    case 'util':
      return 'benchmark fit';
    case 'm':
      return 'this model overall';
    case 'nm':
      return `${a} work on this model`;
    case 'nf':
      return `${a} work on ${b} models`;
    case 'nh':
      return `${a} work on ${b}`;
    case 'wf':
    case 'wh':
      return `"${a}" on ${b}`;
    case 'kh':
      return `${a} files on ${b}`;
    case 'e':
      return `${a} effort overall`;
    case 'ne':
      return `${a} work at ${b} effort`;
    case 'fe':
      return `${a} models at ${b} effort`;
    case 'we':
      return `"${a}" at ${b} effort`;
    case 'prev':
      return name === 'prev:same&short' ? 'short follow-up' : 'same model as last turn';
    default:
      return name;
  }
}
