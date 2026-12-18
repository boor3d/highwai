/**
 * Per-lane online Bayesian probit regression (the AdPredictor update, Graepel et al. 2010).
 *
 * Each lane predicts P(good outcome | features). Every weight is a Gaussian (mean, variance),
 * so the model knows how sure it is: that drives "close call" detection and Thompson sampling.
 * Updates are closed-form and take microseconds. Evidence fades with a half-life, so the
 * router re-adapts when models or habits change.
 */
import { CONTEXT_BASE, NAMED, TOKEN_BASE, Vec } from './features';
import { V2_BASE, v2Prior } from './pairs';

const BETA2 = 1; // noise variance
const HALF_LIFE_MS = 60 * 24 * 3600 * 1000; // evidence halves every 60 days
const MIN_VAR = 1e-4;

/**
 * Prior (mean, variance) per feature. The mean is the starting belief; the variance is how
 * freely it moves. Rule signals start trusted. Features that fire on almost every prompt
 * (lane bias, length, project) get small variances, so one lesson about a kind of task does
 * not spill onto unrelated prompts; the prompt's own words and file kinds carry the learning.
 */
const NAMED_PRIOR: Record<number, [number, number]> = {
  [NAMED['bias']]: [0, 0.003],
  [NAMED['rule:pick']]: [0.9, 0.015],
  [NAMED['rule:default']]: [0.4, 0.02],
  [NAMED['rule:score']]: [0, 0.02],
  [NAMED['ai:pick']]: [0.7, 0.03],
  [NAMED['prev:same']]: [0.05, 0.02],
  [NAMED['prev:same&short']]: [0.6, 0.03],
};
const GENERIC_NAMED_PRIOR: [number, number] = [0, 0.01]; // len:*, is:question, has:code
const CONTEXT_PRIOR: [number, number] = [0, 0.04]; // kind:*, git:kind:*, proj:*
const TOKEN_PRIOR: [number, number] = [0, 0.3]; // words and pairs, scaled by 1/sqrt(n)

export function prior(i: number): [number, number] {
  if (i >= V2_BASE) return v2Prior(i);
  if (i < CONTEXT_BASE) return NAMED_PRIOR[i] ?? GENERIC_NAMED_PRIOR;
  if (i < TOKEN_BASE) return CONTEXT_PRIOR;
  return TOKEN_PRIOR;
}

// ---- Gaussian helpers

const SQRT2PI = Math.sqrt(2 * Math.PI);
const pdf = (t: number) => Math.exp(-0.5 * t * t) / SQRT2PI;
/** erfc with fractional error < 1.2e-7 (Numerical Recipes). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z - 1.26551223 +
        t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}
export const cdf = (t: number) => 0.5 * erfc(-t / Math.SQRT2);
function vFn(t: number) {
  const c = cdf(t);
  return c < 1e-12 ? -t : pdf(t) / c;
}
function gaussian(): number {
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

// ---- model

export interface Weight {
  m: number;
  v: number;
  t: number; // last update time (ms)
}

export interface Prediction {
  p: number; // P(good)
  mean: number; // score mean
  sd: number; // score std-dev from weight uncertainty
}

export class LaneModel {
  w = new Map<number, Weight>();
  /** Weighted count of outcomes this lane has learned from. */
  n = 0;

  /** Weight i as of time `at`, with evidence faded toward the prior. Pure: does not store. */
  get(i: number, at: number): Weight {
    const [m0, v0] = prior(i);
    const cur = this.w.get(i);
    if (!cur) return { m: m0, v: v0, t: at };
    const dt = at - cur.t;
    if (dt <= 0) return cur;
    const f = Math.pow(0.5, dt / HALF_LIFE_MS);
    const prec0 = 1 / v0;
    const precExcess = (1 / cur.v - prec0) * f;
    const infoExcess = (cur.m / cur.v - m0 / v0) * f;
    const prec = prec0 + precExcess;
    return { m: (m0 / v0 + infoExcess) / prec, v: 1 / prec, t: at };
  }

  predict(x: Vec, at: number): Prediction {
    let mean = 0;
    let varW = 0;
    for (const [i, val] of x) {
      const w = this.get(i, at);
      mean += w.m * val;
      varW += w.v * val * val;
    }
    return { p: cdf(mean / Math.sqrt(BETA2 + varW)), mean, sd: Math.sqrt(varW) };
  }

  /** Thompson sample: draw a plausible P(good) from the posterior, plus `extraSd` of outside uncertainty. */
  sample(x: Vec, at: number, extraSd = 0): number {
    const { mean, sd } = this.predict(x, at);
    return cdf((mean + Math.sqrt(sd * sd + extraSd * extraSd) * gaussian()) / Math.sqrt(BETA2));
  }

  /** Learn from one outcome. `good` is the label, `weight` in (0,1] how much to trust it. */
  update(x: Vec, good: boolean, weight: number, at: number) {
    const y = good ? 1 : -1;
    const cur = x.map(([i, val]) => ({ i, val, w: this.get(i, at) }));
    let mean = 0;
    let s2 = BETA2;
    for (const c of cur) {
      mean += c.w.m * c.val;
      s2 += c.w.v * c.val * c.val;
    }
    const s = Math.sqrt(s2);
    const t = (y * mean) / s;
    const v = vFn(t);
    const wv = v * (v + t);
    for (const c of cur) {
      const m = c.w.m + weight * y * c.val * (c.w.v / s) * v;
      const vv = Math.max(MIN_VAR, c.w.v * (1 - weight * c.val * c.val * (c.w.v / s2) * wv));
      this.w.set(c.i, { m, v: vv, t: at });
    }
    this.n += weight;
  }

  toJSON() {
    return { n: this.n, w: [...this.w].map(([i, w]) => [i, +w.m.toFixed(6), +w.v.toFixed(6), w.t]) };
  }

  static fromJSON(o: any): LaneModel {
    const lm = new LaneModel();
    lm.n = o?.n ?? 0;
    for (const [i, m, v, t] of o?.w ?? []) lm.w.set(i, { m, v, t });
    return lm;
  }
}
