/**
 * The "good enough" rule: on easy, low-stakes prompts, pick the option that uses the least of
 * your plan among those nearly as good as the best. It runs after learning, so a light pick you
 * redo or rate down loses ground and drops out by itself.
 */
import { Needs } from '../rubric';

/** A lighter option has to save at least this much (1.25× less usage) to be worth any drop in fit. */
export const MIN_SAVING = 1.25;

/** 1 up to level 1 of 3, falling to 0 at `zeroAt`. */
const ease = (v: number | undefined, zeroAt: number) => Math.max(0, Math.min(1, (zeroAt - (v ?? 0)) / (zeroAt - 1 / 3)));
/** 1 up to level 2 of 3, falling to 0 at level 3. */
const notTop = (v: number | undefined) => Math.max(0, Math.min(1, 3 - 3 * (v ?? 0)));

/**
 * How far behind the best a lighter option may be, in fit units: the full allowance for easy work,
 * nothing once it takes real thinking or a mistake is costly (level 2 of 3). Nothing either for the
 * biggest jobs, for requests with no concrete target, or where the look is the point (level 3):
 * visual skill is only estimated, too thin a basis to trade quality on.
 */
export function allowance(needs: Needs, points: number): number {
  const e = Math.min(ease(needs.reasoning, 2 / 3), ease(needs.risk, 2 / 3), notTop(needs.agentic), notTop(needs.vague), notTop(needs.visual));
  return (Math.max(0, points) / 100) * e;
}

export interface Option {
  /** Fit, 0–1. */
  util: number;
  /** What learning adds, in score units. */
  learned: number;
  /** Benchmark cost per task. */
  cost?: number;
}

/** Fit with learning folded in, so "3 points" means the same with or without it. */
const standing = (o: Option, fitScale: number) => o.util + o.learned / fitScale;

/** Every option within the allowance of `best` that saves enough to bother, lightest first. */
export function lighter<T extends Option>(best: T, options: T[], allowed: number, fitScale: number): T[] {
  if (!(allowed > 0) || !(best.cost! > 0)) return [];
  const floor = standing(best, fitScale) - allowed;
  return options
    .filter((o) => o !== best && o.cost! > 0 && o.cost! * MIN_SAVING <= best.cost! && standing(o, fitScale) >= floor)
    .sort((a, b) => a.cost! - b.cost! || standing(b, fitScale) - standing(a, fitScale));
}
