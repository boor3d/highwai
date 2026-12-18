/**
 * What each model is good at, on the same dimensions the rubric scores a task on.
 *
 * intelligence, coding, agentic and speed come from Artificial Analysis when its data is
 * cached (Intelligence / Coding / Agentic Index, output speed, time to first answer token),
 * for the benchmark variant at the effort highwAI will run. Visual skill has no free benchmark,
 * so it comes from built-in estimates. Everything can be overridden per model in settings.
 */
import { AACache, AAModel } from './aa';
import { EFFORTS, ModelInfo } from './models';

export const DIMS = ['intelligence', 'coding', 'agentic', 'visual', 'speed'] as const;
export type Dim = (typeof DIMS)[number];
export type Caps = Record<Dim, number>;

export interface Profile {
  caps: Caps;
  /** Which dimensions came from benchmarks, and the benchmark entry used. */
  aa?: { name: string; dims: Dim[]; /** When the intelligence score was last published, if it no longer is (ms). */ lastPublished?: number };
  /** Benchmark cost per task in US dollars, from the nearest effort variant that has one. */
  cost?: number;
  /** Seconds to the first answer token at this effort, when benchmarked. */
  wait?: number;
}

/**
 * Built-in estimates at medium effort, 0–1. Used where benchmarks are missing, and as a
 * 20% blend where they are not. Visual is always from here.
 */
const BUILT_IN: Record<string, Caps> = {
  fable: { intelligence: 0.97, coding: 0.95, agentic: 0.95, visual: 0.75, speed: 0.25 },
  opus: { intelligence: 0.9, coding: 0.92, agentic: 0.92, visual: 0.65, speed: 0.4 },
  sonnet: { intelligence: 0.78, coding: 0.82, agentic: 0.8, visual: 0.55, speed: 0.7 },
  haiku: { intelligence: 0.6, coding: 0.62, agentic: 0.6, visual: 0.4, speed: 0.95 },
  'gpt-6.3-astra': { intelligence: 0.95, coding: 0.93, agentic: 0.92, visual: 0.92, speed: 0.45 },
  'gpt-6.2-astra': { intelligence: 0.9, coding: 0.88, agentic: 0.87, visual: 0.85, speed: 0.45 },
  'gpt-6-astra': { intelligence: 0.84, coding: 0.82, agentic: 0.8, visual: 0.78, speed: 0.45 },
  'gpt-6.2-sol': { intelligence: 0.82, coding: 0.85, agentic: 0.82, visual: 0.65, speed: 0.75 },
  'gpt-6.1-sol': { intelligence: 0.78, coding: 0.8, agentic: 0.76, visual: 0.6, speed: 0.75 },
  'gpt-6-sol': { intelligence: 0.72, coding: 0.74, agentic: 0.7, visual: 0.55, speed: 0.72 },
  'gpt-6.1-terra': { intelligence: 0.74, coding: 0.68, agentic: 0.8, visual: 0.88, speed: 0.85 },
  'gpt-6-luna': { intelligence: 0.6, coding: 0.6, agentic: 0.58, visual: 0.45, speed: 0.95 },
  'gpt-5.6-luna': { intelligence: 0.5, coding: 0.5, agentic: 0.48, visual: 0.38, speed: 0.95 },
};

/** A model we have no estimate for: guess from its family and generation. */
function guess(m: ModelInfo): Caps {
  const id = m.id.toLowerCase();
  const fam = Object.keys(BUILT_IN).find((k) => k.split('-').pop() === id.split('-').pop());
  const base: Caps = fam ? { ...BUILT_IN[fam] } : { intelligence: 0.7, coding: 0.7, agentic: 0.7, visual: 0.55, speed: 0.6 };
  if (/visual|computer use|image/i.test(m.description)) base.visual = Math.max(base.visual, 0.85);
  if (/fast|affordable|lightweight|easier/i.test(m.description)) base.speed = Math.max(base.speed, 0.85);
  if (/legacy|previous generation/i.test(m.description)) for (const d of ['intelligence', 'coding', 'agentic'] as const) base[d] -= 0.06;
  return base;
}

/** How effort shifts the built-in estimates, relative to medium. */
const EFFORT_SHIFT: Record<string, [number, number]> = {
  // [quality delta, speed delta] against medium. Quality deltas follow the Artificial Analysis
  // Intelligence Index across effort variants (Opus 5.5 and GPT-6.3 Astra, Dec 2026).
  low: [-0.15, 0.12],
  medium: [0, 0],
  high: [0.05, -0.1],
  xhigh: [0.08, -0.2],
  max: [0.1, -0.3],
};

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const norm = (s: string) => s.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

const VARIANT_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'non-reasoning'];
/**
 * Read an entry's variant from its name: "GPT-6.3 Astra (High)", "Claude Opus 5.5 (High, Default Fallback)".
 * `clean` is false for special builds ("Daybreak Blue, max", "Max, Opus 4.8 Fallback") that a harness never runs.
 */
export function variantOf(name: string): { effort: string; clean: boolean } {
  const inner = /\(([^)]*)\)\s*$/.exec(name)?.[1];
  if (!inner) return { effort: 'medium', clean: true };
  const parts = inner.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const effort = parts.find((x) => VARIANT_EFFORTS.includes(x)) ?? 'medium';
  const clean = parts.every((x) => VARIANT_EFFORTS.includes(x) || x === 'default fallback');
  return { effort, clean };
}

/** The benchmark entries for a model, one per effort variant it can run at. */
export function aaEntries(m: ModelInfo, cache: AACache | undefined): AAModel[] {
  if (!cache) return [];
  let all: AAModel[];
  if (m.harness === 'claude') {
    // Claude aliases ("opus") follow the newest model of that family: take the newest benchmarked one.
    const fam = new RegExp(`^claude ${m.id}\\b`);
    const cands = cache.models.filter((x) => fam.test(norm(x.name)) && variantOf(x.name).clean);
    const newest = cands.map((x) => norm(x.name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
    all = cands.filter((x) => norm(x.name) === newest);
  } else {
    const want = norm(m.id);
    all = cache.models.filter((x) => (norm(x.name) === want || norm(x.slug) === want) && variantOf(x.name).clean);
  }
  // Non-reasoning variants are not something either harness runs.
  return all.filter((x) => variantOf(x.name).effort !== 'non-reasoning');
}

const effortRank = (e: string) => {
  const i = (EFFORTS as readonly string[]).indexOf(e);
  return i >= 0 ? i : e === 'minimal' ? -1 : EFFORTS.length; // ultra, persistent: above max
};

/** The entry nearest to `effort` that has a value for `field`, and its effort. */
function nearest(entries: AAModel[], effort: string, has: (x: AAModel) => boolean) {
  const at = effortRank(effort);
  const ok = entries.filter(has);
  ok.sort((a, b) => {
    const da = Math.abs(effortRank(variantOf(a.name).effort) - at);
    const db = Math.abs(effortRank(variantOf(b.name).effort) - at);
    // Tie: prefer the lower effort, so data never flatters a model.
    return da - db || effortRank(variantOf(a.name).effort) - effortRank(variantOf(b.name).effort);
  });
  return ok[0] ? { entry: ok[0], effort: variantOf(ok[0].name).effort } : undefined;
}

/** Scale benchmark numbers to 0–1 against the best model Artificial Analysis lists. */
function scales(cache: AACache) {
  const max = (k: 'intelligence' | 'coding' | 'agentic') => Math.max(1, ...cache.models.map((x) => x[k] ?? 0));
  return { intelligence: max('intelligence'), coding: max('coding'), agentic: max('agentic') };
}
let scaleMemo: { cache: AACache; s: ReturnType<typeof scales> } | undefined;

function speedFrom(tps: number | null, ttfat: number | null): number | undefined {
  if (tps == null && ttfat == null) return undefined;
  const t = tps == null ? undefined : clamp(Math.log(tps / 20) / Math.log(400 / 20));
  // A wait under ~5 s feels instant; from there each doubling counts the same, up to 3 minutes.
  const l = ttfat == null ? undefined : clamp(1 - Math.log(Math.max(ttfat, 5) / 5) / Math.log(180 / 5));
  return t != null && l != null ? 0.4 * t + 0.6 * l : (t ?? l)!;
}

export function profile(m: ModelInfo, effort: string, cache: AACache | undefined, overrides?: Partial<Caps>): Profile {
  const base = BUILT_IN[m.id] ? { ...BUILT_IN[m.id] } : guess(m);
  const shift = (e: string) => EFFORT_SHIFT[e] ?? (effortRank(e) > EFFORTS.length - 1 ? EFFORT_SHIFT.max : EFFORT_SHIFT.low);
  const [dq, ds] = shift(effort);
  for (const d of ['intelligence', 'coding', 'agentic'] as const) base[d] = clamp(base[d] + dq);
  base.speed = clamp(base.speed + ds);

  let aa: Profile['aa'];
  let cost: number | undefined;
  let wait: number | undefined;
  const entries = aaEntries(m, cache);
  if (entries.length && cache) {
    if (scaleMemo?.cache !== cache) scaleMemo = { cache, s: scales(cache) };
    const sc = scaleMemo.s;
    const dims: Dim[] = [];
    const names = new Set<string>();
    // Measured value for a dimension, from the nearest effort variant that has one, moved by the
    // usual effort difference when that variant isn't the effort it will run at.
    const measured = (d: 'intelligence' | 'coding' | 'agentic') => {
      const n = nearest(entries, effort, (x) => x[d] != null);
      if (!n) return undefined;
      names.add(n.entry.name);
      return clamp(n.entry[d]! / sc[d] + dq - shift(n.effort)[0]);
    };
    const int = measured('intelligence');
    const lastPublished = nearest(entries, effort, (x) => x.intelligence != null)?.entry.kept?.intelligence;
    if (int != null) {
      // The free tier measures intelligence only. Coding and agentic stay estimates, but move
      // halfway with how far the measurement is from the built-in guess.
      const off = int - base.intelligence;
      base.intelligence = clamp(0.8 * int + 0.2 * base.intelligence);
      dims.push('intelligence');
      for (const d of ['coding', 'agentic'] as const) {
        const v = measured(d);
        if (v != null) {
          base[d] = clamp(0.8 * v + 0.2 * base[d]);
          dims.push(d);
        } else base[d] = clamp(base[d] + 0.5 * off);
      }
    }
    const sp = nearest(entries, effort, (x) => x.tps != null || x.ttfat != null);
    if (sp) {
      const v = speedFrom(sp.entry.tps, sp.entry.ttfat)!;
      base.speed = clamp(0.8 * clamp(v + ds - shift(sp.effort)[1]) + 0.2 * base.speed);
      dims.push('speed');
      names.add(sp.entry.name);
      if (sp.effort === effort && sp.entry.ttfat != null) wait = sp.entry.ttfat;
    }
    const co = nearest(entries, effort, (x) => x.cost != null && x.cost > 0);
    if (co) cost = co.entry.cost!;
    if (dims.length) aa = { name: [...names].join(' · '), dims, ...(lastPublished ? { lastPublished } : {}) };
  }
  for (const [d, v] of Object.entries(overrides ?? {})) if (typeof v === 'number' && (DIMS as readonly string[]).includes(d)) base[d as Dim] = clamp(v);
  return { caps: base, aa, cost, wait };
}
