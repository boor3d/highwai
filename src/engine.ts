import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { AACache, loadAaCache, maybeRefreshAa } from './aa';
import { Caps, profile } from './capabilities';
import { Conversation } from './conversation';
import { askClaude, runClaude } from './harness/claude';
import { runCodex } from './harness/codex';
import { locate } from './harness/locate';
import { AgentEvent, HarnessId, RunHandle, Tokens } from './harness/types';
import { projectId, words } from './learn/features';
import { DecisionRecord, endSignals, manualPickSignals, nextPromptSignals, RewardSpec } from './learn/feedback';
import { plainReason, taskPhrase } from './why';
import { allowance, lighter } from './learn/enough';
import { estimateSd, fit, isEffortFeature, pairFeatures, v2Prior, V2_KEY } from './learn/pairs';
import { computeStats, Stats } from './learn/stats';
import { Store } from './learn/store';
import { allModels, EFFORTS, effortUp, ModelInfo, modelKeyOf, nearestEffort, normEffort, pairKey, pickId, routeForModel, routeForPick } from './models';
import { classifierPrompt, parseClassifierReply, parseEffortPin, parseOverride, Route, RouteDecision, routeByRules } from './router';
import { keywordReading, looksLikeFollowUp, NEED_LABEL, Needs, NEEDS, Reading, RubricReader, trivialReading, within } from './rubric';

/** Everything the router needs, whether it comes from VS Code settings or the CLI config file. */
export interface Settings {
  routes: Route[];
  /** adaptive: rubric + benchmarks + learning over every model; rules: lane keywords; ai: Haiku picks a lane. */
  routingMode: 'adaptive' | 'rules' | 'ai';
  /** Adaptive: how a prompt is read. ai: the classifier model scores it; keywords: instant word lists. */
  rubric: 'ai' | 'keywords';
  classifierModel: string;
  /** Adaptive: the highest reasoning effort Auto may choose. */
  maxEffort: string;
  /** Adaptive: on easy, low-stakes prompts, how many points of fit to give up for a lighter model. 0 turns it off. */
  goodEnough: number;
  /** Adaptive: models Auto never picks ("claude:fable", "gpt-6-sol"…). You can still pick them by hand. */
  excludeModels: string[];
  /** Adaptive: your own capability numbers (0–1) per model id, over the benchmarks. */
  modelProfiles: Record<string, Partial<Caps>>;
  stickyFollowUps: boolean;
  shareContextAcrossHarnesses: boolean;
  /** Record decisions and outcomes, and learn from them. */
  learning: boolean;
  /** Adaptive mode: on near-ties, sometimes try the runner-up so its estimate stays honest. */
  explore: boolean;
  claudePath: string;
  claudePermissionMode: string;
  codexPath: string;
  codexSandbox: string;
}

/** The built-in defaults live in package.json so the extension and the CLI share one copy. */
export function defaultSettings(): Settings {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const props = require('../package.json').contributes.configuration.properties;
  const d = (k: string) => props[`highwai.${k}`].default;
  return {
    routes: d('routes'),
    routingMode: d('routingMode'),
    rubric: d('rubric'),
    classifierModel: d('classifierModel'),
    maxEffort: d('maxEffort'),
    goodEnough: d('goodEnough'),
    excludeModels: d('excludeModels'),
    modelProfiles: d('modelProfiles'),
    stickyFollowUps: d('stickyFollowUps'),
    shareContextAcrossHarnesses: d('shareContextAcrossHarnesses'),
    learning: d('learning.enabled'),
    explore: d('learning.explore'),
    claudePath: d('claude.path'),
    claudePermissionMode: d('claude.permissionMode'),
    codexPath: d('codex.path'),
    codexSandbox: d('codex.sandbox'),
  };
}

/** Shared by the CLI and the VS Code extension, so both learn from one history. */
export const defaultStateDir = () =>
  path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'highwai');

/** Models within this much P(good) of the best are candidates for exploration. */
const EXPLORE_GAP = 0.03;
/** …and within this much benchmark fit of it. */
const EXPLORE_FIT_GAP = 0.02;
/** A model whose gap to the best is within this many standard deviations of estimate error is a contender… */
const EXPLORE_EST_SDS = 2.5;
/** …but never one more than this far behind on fit: quality first. */
const EXPLORE_MAX_GAP = 0.06;
/** The fit enters the learned score as (fit − 0.6) × 4. */
const FIT_SCALE = 4;
/** At most this share of prompts try something other than the best pick. */
const EXPLORE_RATE = 0.15;
/** How long Enter waits for the AI reading. It usually takes about a second, and starts while you type. */
const READ_WAIT_MS = 1500;
/** How long a model that failed for access reasons stays out of Auto's picks. */
const UNAVAILABLE_MS = 7 * 24 * 3600 * 1000;
/** Errors that mean "you can't use this model", not "the model did badly". */
const UNAVAILABLE_RE =
  /usage credits|requires? (a |an )?(paid|upgrade|subscription|plan)|not available (on|for|to) (your|this)|isn't available|is not available|does not exist|do(es)? not have access|don't have access|no access to|not supported|unsupported model|model_not_found|unknown model|invalid model|model .{0,40}not found/i;

export interface Candidate {
  /** Model pick id, "codex:gpt-6.3-astra". */
  key: string;
  /** The model at this effort, "codex:gpt-6.3-astra@high": what Auto ranks and learns. */
  ckey: string;
  info: ModelInfo;
  route: Route;
  effort: string;
  caps: Caps;
  /** Benchmark entry and the dimensions it supplied. */
  aa?: { name: string; dims: string[] };
  /** Rubric fit, 0–1, before learning. */
  util: number;
  /** The quality part of the fit, before speed and usage. */
  quality: number;
  parts: Partial<Record<keyof Caps, number>>;
  /** 0–1: how much of your plan this variant uses, against the heaviest one on its harness. */
  usage: number;
  /** Benchmark cost per task, the proxy for plan usage the good-enough rule compares. */
  cost?: number;
  /** Seconds to the first answer, when benchmarked at this effort. */
  wait?: number;
  /** Above maxEffort: ranked so a redo there can be learned, but Auto only picks it when asked. */
  overCap: boolean;
  /**
   * How unsure the fit is because it rests on estimates rather than benchmarks, in fit units.
   * Shrinks as your own outcomes for this kind of option come in.
   */
  est: number;
  /** Learned P(good), and its uncertainty. */
  p: number;
  sd: number;
  /** What learning adds on top of the fit (in score units), and its strongest parts. */
  learned: number;
  top: [string, number][];
  vec: [number, number][];
}

export interface Decided {
  d: RouteDecision;
  /** Present when learning is on and the model is in the catalog. */
  rec?: DecisionRecord;
  /** Adaptive mode: how the prompt was read, and every model ranked. */
  reading?: Reading;
  cands?: Candidate[];
  /** The stronger option the good-enough rule passed over for a lighter one. */
  over?: Candidate;
  /** Next-best routes, tried in order if the chosen model turns out to be unavailable. */
  fallbacks?: Route[];
  /** An effort the user pinned for this prompt. */
  effortPin?: string;
}

/** One side of a /compare: a model at an effort, answering read-only. */
export interface CompareSide {
  route: Route;
  /** Pair key, "claude:opus@xhigh". */
  ckey?: string;
  reason: string;
  finalText: string;
  failed: boolean;
  sessionId?: string;
  total?: Tokens;
}

/** Two options answering the same prompt side by side; the user picks the better one. */
export interface Compare {
  id: string;
  prompt: string;
  a: CompareSide;
  b: CompareSide;
  rec?: DecisionRecord;
  /** Chat state before the compare, so picking the second answer can rewrite it. */
  turnsBefore: number;
  aborted: boolean;
  picked?: 'a' | 'b' | 'tie';
}

/** Told to both sides of a /compare. Their harness is read-only as well. */
const COMPARE_NOTE =
  'Side-by-side comparison: another assistant is answering this same request in parallel, and the user will pick the better answer. ' +
  'Do not modify any files. Investigate as needed, then answer, or describe exactly what you would change and why. ' +
  'If the user picks your answer they may ask you to apply it next.';

export interface Turn {
  handle?: RunHandle;
  /** Resolves with the final reply once the harness exits and the turn is recorded. */
  finished: Promise<{ finalText: string; failed: boolean; aborted: boolean }>;
}

const pct = (p: number) => Math.round(p * 100) + '%';

/** "codex:gpt-6.3-astra@high" → pick and effort. */
export function splitPick(routeId: string): { pick: string; effort?: string } {
  const m = /^(.*)@([\w-]+)$/.exec(routeId ?? '');
  const effort = m ? normEffort(m[2]) : undefined;
  return effort ? { pick: m![1] || 'auto', effort } : { pick: routeId };
}

/** "think harder", "be more careful"…: a short nudge to rerun the last model one effort higher. */
export const THINK_HARDER =
  /\b(think (harder|more|longer|deeper|it through|again)|try harder|more (carefully|thoroughly)|be (more )?(careful|thorough)|dig deeper|go deeper|reason (harder|more))\b/i;

interface Pins {
  forced?: RouteDecision;
  /** An effort the user asked for: !high, @opus:max, the picker, or "think harder". */
  effort?: string;
  /** "think harder": the previous model, one effort up. */
  nudge?: boolean;
  prompt: string;
}

/** "visual · coding · hard", the needs that stand out. */
export function needsText(n: Needs): string {
  const strong = (NEEDS as readonly (keyof Needs)[])
    .filter((k) => !['speed', 'reasoning', 'vague', 'risk'].includes(k) && n[k] >= 0.5)
    .sort((a, b) => n[b] - n[a])
    .map((k) => NEED_LABEL[k]);
  if (n.reasoning >= 0.67) strong.push('hard');
  if (n.vague >= 0.9) strong.push('open-ended');
  if (n.risk >= 0.66) strong.push('high stakes');
  if (n.speed >= 0.67) strong.push('quick');
  return strong.length ? strong.join(' · ') : 'general task';
}

export class Engine {
  private store?: Store;
  private rated = new Set<string>();
  readonly reader: RubricReader;
  /** The latest decision, for /why. */
  last?: Decided;
  /** Called when fresh benchmark data lands, or a refresh fails. */
  onBenchmarks?: (err?: Error) => void;

  constructor(public s: Settings, readonly stateDir = defaultStateDir()) {
    this.reader = new RubricReader(
      () => locate('claude', this.s.claudePath),
      () => this.s.classifierModel,
    );
  }

  get learner(): Store | undefined {
    if (!this.s.learning) return undefined;
    if (!this.store) {
      try {
        this.store = new Store(path.join(this.stateDir, 'learn'));
      } catch {
        return undefined; // unwritable state dir: route without learning
      }
    }
    return this.store;
  }

  get benchmarks(): AACache | undefined {
    maybeRefreshAa(this.stateDir, (e) => this.onBenchmarks?.(e));
    return loadAaCache(this.stateDir);
  }

  // ---------------------------------------------------------------- availability

  private unavailablePath = () => path.join(this.stateDir, 'unavailable.json');

  unavailable(): Record<string, { until: number; reason: string }> {
    try {
      const all = JSON.parse(fs.readFileSync(this.unavailablePath(), 'utf8'));
      return Object.fromEntries(Object.entries(all).filter(([, v]: any) => v?.until > Date.now())) as any;
    } catch {
      return {};
    }
  }

  private setUnavailable(key: string, reason?: string) {
    const all = this.unavailable();
    if (reason) all[key] = { until: Date.now() + UNAVAILABLE_MS, reason: reason.slice(0, 200) };
    else if (all[key]) delete all[key];
    else return;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(this.unavailablePath(), JSON.stringify(all, null, 2));
    } catch {
      /* best effort */
    }
  }

  /** Let Auto use every model again. */
  clearUnavailable() {
    try {
      fs.unlinkSync(this.unavailablePath());
    } catch {
      /* none */
    }
  }

  // ---------------------------------------------------------------- picking by hand

  /**
   * A picked lane id ("visual") or model ("codex:gpt-6.1-terra") as a route. A pick may carry an
   * effort: "codex:gpt-6.3-astra@high", "auto@xhigh" (Auto picks the model, at that effort).
   */
  resolvePick(routeId: string): Route | undefined {
    const { pick, effort } = splitPick(routeId);
    if (!pick || pick === 'auto') return undefined;
    const r = this.s.routes.find((x) => x.id === pick) ?? routeForPick(pick, this.s.routes);
    return r && effort ? { ...r, effort } : r;
  }

  private forcedRoute(text: string, routeId: string): RouteDecision | undefined {
    const picked = this.resolvePick(routeId);
    if (picked) {
      const isLane = this.s.routes.includes(picked);
      return { route: picked, prompt: text, reason: isLane ? 'pinned lane' : 'picked model', plain: 'Your pick', how: 'picker' };
    }
    const o = parseOverride(text, this.s.routes);
    if (!o) return undefined;
    const tag = /^\s*(@[\w.:-]+)/.exec(text)?.[1] ?? `@${o.route.id}`;
    return { route: o.route, prompt: o.prompt, reason: tag, plain: 'Your pick', how: 'override' };
  }

  /** What the user fixed for this prompt: a model, an effort, or both. */
  private pins(text: string, routeId: string, convo: Conversation, effort?: string): Pins {
    const ep = parseEffortPin(text);
    let forced = this.forcedRoute(ep.prompt, routeId);
    const prompt = forced?.prompt ?? ep.prompt;
    // Most specific first: typed !high, typed @opus:max, the picker's effort, a lane's own effort.
    const typed = forced?.how === 'override' ? forced.route.effort : undefined;
    let pin = ep.effort ?? typed ?? normEffort(effort) ?? splitPick(routeId).effort ?? forced?.route.effort;
    // "think harder" right after a reply: the same model, one effort up.
    const last = convo.lastRoute;
    let nudge = false;
    if (!forced && !pin && last && THINK_HARDER.test(prompt) && prompt.split(/\s+/).filter(Boolean).length <= 10) {
      const info = allModels().find((m) => m.harness === last.harness && m.id === last.model);
      pin = effortUp(info, last.effort);
      forced = { route: { ...last, effort: pin }, prompt, reason: `think harder → ${pin}`, plain: `Same model, thinking harder (${pin})`, how: 'override' };
      nudge = true;
    }
    if (forced && pin) forced = { ...forced, route: { ...forced.route, effort: pin } };
    return { forced, effort: pin, prompt, nudge };
  }

  // ---------------------------------------------------------------- reading and ranking

  private previousPrompt(convo: Conversation): string | undefined {
    for (let i = convo.turns.length - 1; i >= 0; i--) if (convo.turns[i].role === 'user') return convo.turns[i].text;
    return undefined;
  }

  /** Context for the AI reading: only for short prompts, which lean on what came before. */
  private contextFor(prompt: string, convo: Conversation) {
    return prompt.split(/\s+/).filter(Boolean).length <= 12 ? this.previousPrompt(convo) : undefined;
  }

  /** Short, no topic of its own that the word lists can see. It may still be a new task: see decide(). */
  private isFollowUp(prompt: string, kw: Reading, convo: Conversation) {
    return this.s.stickyFollowUps && !!convo.lastRoute && kw.hits === 0 && prompt.split(/\s+/).filter(Boolean).length <= 8;
  }

  /** The best reading available right now, without waiting. */
  private quickReading(prompt: string, convo: Conversation): Reading {
    const trivial = trivialReading(prompt);
    if (trivial) return trivial;
    const ai = this.s.rubric === 'ai' ? this.reader.cached(prompt, this.contextFor(prompt, convo)) : undefined;
    const kw = keywordReading(prompt);
    if (ai && !(this.isFollowUp(prompt, kw, convo) && looksLikeFollowUp(prompt))) return ai;
    if (this.isFollowUp(prompt, kw, convo) && convo.lastNeeds) return { ...kw, needs: convo.lastNeeds };
    return kw;
  }

  /** Start the AI reading while the user types. Resolves when it is ready (or failed). */
  prefetch(text: string, routeId: string, convo: Conversation, cwd: string): Promise<unknown> | undefined {
    if (this.s.routingMode !== 'adaptive' || this.s.rubric !== 'ai') return undefined;
    if (this.forcedRoute(text, routeId)) return undefined;
    if (text.trim().split(/\s+/).length < 3 || text.trim().startsWith('/') || trivialReading(text)) return undefined;
    return this.reader.prefetch(text, cwd, this.contextFor(text, convo));
  }

  /** True while an AI reading for this text is on its way. */
  reading(text: string, convo: Conversation): boolean {
    return this.s.rubric === 'ai' && this.reader.pending(text, this.contextFor(text, convo));
  }

  /**
   * Every usable model at every effort it accepts, scored for this task, best first. Levels above
   * maxEffort are marked overCap. `include` keeps a hand-picked model in even if Auto would skip it.
   */
  rank(reading: Reading, prompt: string, convo: Conversation, at = Date.now(), opts: { include?: string } = {}): Candidate[] {
    const store = this.learner;
    const model = store?.lane(V2_KEY);
    const aa = this.benchmarks;
    const off = this.unavailable();
    const exclude = new Set(this.s.excludeModels.map((x) => x.toLowerCase()));
    const ws = words(prompt);
    const prevModel = convo.lastRoute ? pickId({ harness: convo.lastRoute.harness, id: convo.lastRoute.model }) : undefined;
    const short = prompt.trim().split(/\s+/).length <= 8;
    // A short prompt leans on the previous model only while its reading is a guess. Once it has been
    // read, what it needs decides.
    const guessed = reading.source !== 'ai' && !reading.task;
    const capAt = EFFORTS.indexOf(this.s.maxEffort);
    const cap = capAt < 0 ? EFFORTS.length - 1 : capAt;

    type Raw = { m: ModelInfo; key: string; effort: string; prof: ReturnType<typeof profile> };
    const raw: Raw[] = [];
    for (const m of allModels()) {
      const key = pickId(m);
      if ((off[key] || exclude.has(key) || exclude.has(m.id.toLowerCase())) && key !== opts.include) continue;
      for (const effort of m.efforts) raw.push({ m, key, effort, prof: profile(m, effort, aa, this.s.modelProfiles?.[m.id]) });
    }

    // Plan usage, per harness (Claude and Codex plans are separate budgets): benchmark cost per
    // task on a log scale, lightest variant 0, heaviest 1. Without costs, by effort level.
    const range = new Map<string, [number, number]>();
    for (const r of raw) {
      if (!r.prof.cost) continue;
      const [lo, hi] = range.get(r.m.harness) ?? [Infinity, 0];
      range.set(r.m.harness, [Math.min(lo, r.prof.cost), Math.max(hi, r.prof.cost)]);
    }
    const usageOf = (r: Raw) => {
      const rg = range.get(r.m.harness);
      if (r.prof.cost && rg && rg[1] > rg[0]) return Math.log(r.prof.cost / rg[0]) / Math.log(rg[1] / rg[0]);
      return EFFORTS.indexOf(r.effort) / (EFFORTS.length - 1);
    };

    const out: Candidate[] = [];
    for (const r of raw) {
      const { m, key, effort, prof } = r;
      const usage = usageOf(r);
      const f = fit(reading.needs, prof.caps, usage);
      const { vec, names } = pairFeatures({ key, harness: m.harness, model: m.id, effort }, reading.needs, f.util, { words: ws, prevModel, short: short && guessed });
      let p = f.util;
      let sd = 0;
      let learned = 0;
      let top: [string, number][] = [];
      let est = estimateSd(f.weights, prof.aa?.dims ?? []);
      if (model) {
        const pr = model.predict(vec, at);
        p = pr.p;
        sd = pr.sd;
        // Evidence about this option (its model, family, effort, kind of work) replaces the guess.
        const priorSd = Math.sqrt(vec.reduce((a, [i, v]) => a + (v2Prior(i)[1] * v) ** 2, 0));
        est *= Math.min(1, priorSd > 0 ? sd / priorSd : 1);
        const contrib = names.map((nm, k) => [nm, model.get(vec[k][0], at).m * vec[k][1]] as [string, number]);
        const utilPart = contrib.find(([nm]) => nm === 'util')?.[1] ?? 0;
        learned = pr.mean - utilPart;
        top = contrib.filter(([nm]) => nm !== 'util').filter(([, c]) => Math.abs(c) > 0.01).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1])).slice(0, 3);
      }
      const route = { ...routeForModel(m.harness, m.id, this.s.routes), effort };
      out.push({
        key,
        ckey: pairKey(key, effort),
        info: m,
        route,
        effort,
        caps: prof.caps,
        aa: prof.aa,
        util: f.util,
        quality: f.quality,
        parts: f.parts,
        usage,
        cost: prof.cost,
        wait: prof.wait,
        overCap: EFFORTS.indexOf(effort) > cap && effort !== m.efforts[0],
        est,
        p,
        sd,
        learned,
        top,
        vec,
      });
    }
    return out.sort((x, y) => y.p - x.p || y.util - x.util);
  }

  /** Candidates the user's pins allow: one model, one effort, or both. */
  private pool(cands: Candidate[], pins: Pins): Candidate[] {
    let pool = pins.effort ? cands : cands.filter((c) => !c.overCap);
    const f = pins.forced?.route;
    if (f) pool = pool.filter((c) => c.key === pickId({ harness: f.harness, id: f.model }));
    if (pins.effort) pool = pool.filter((c) => c.effort === nearestEffort(c.info, pins.effort!));
    return pool;
  }

  /** How far behind the best a lighter option may be here, in fit units. */
  allowance(reading: Reading): number {
    // Word lists miss hard problems too often to trade quality on.
    if (reading.source !== 'ai' && !reading.task) return 0;
    return allowance(reading.needs, this.s.goodEnough);
  }

  /** The pick from a ranked pool: the best, or a lighter option that is good enough for the task. */
  private choose(pool: Candidate[], reading: Reading, pins: Pins): { pick?: Candidate; over?: Candidate; light: Candidate[] } {
    const best = pool[0];
    // A model or effort asked for by hand is not second-guessed.
    if (!best || pins.forced || pins.effort) return { pick: best, light: [] };
    const light = lighter(best, pool, this.allowance(reading), FIT_SCALE);
    return light.length ? { pick: light[0], over: best, light } : { pick: best, light };
  }

  /** "good enough: 1.4 pt behind gpt-6.3-astra · medium, 2.6× less usage" */
  enoughNote(c: Candidate, over: Candidate): string {
    const gap = (over.util - c.util) * 100;
    const x = over.cost! / c.cost!;
    return `good enough: ${gap < 0.1 ? 'level with' : `${gap.toFixed(1)} pt behind`} ${over.info.id} · ${over.effort}, ${x < 10 ? x.toFixed(1) : Math.round(x)}× less usage`;
  }

  private reasonFor(c: Candidate, reading: Reading, cands: Candidate[], over?: Candidate): string {
    if (over) return `${needsText(reading.needs)} → fit ${pct(c.util)} · ${this.enoughNote(c, over)}`;
    const bestFit = cands.filter((x) => !x.overCap).sort((a, b) => b.util - a.util)[0];
    const learnedNote = bestFit && bestFit.key !== c.key ? ` · learned: over ${bestFit.info.id}` : '';
    const src = reading.source === 'ai' || reading.task ? '' : ' · keywords';
    return `${needsText(reading.needs)} → fit ${pct(c.util)}${learnedNote}${this.effortNote(c, cands)}${src}`;
  }

  /** Why not one effort higher: "xhigh +0.4 pt for 3× the wait". */
  effortNote(c: Candidate, cands: Candidate[]): string {
    const mine = cands.filter((x) => x.key === c.key && (!x.overCap || x.ckey === c.ckey)).sort((a, b) => EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort));
    const up = mine[mine.findIndex((x) => x.ckey === c.ckey) + 1];
    if (!up) return '';
    const gain = (up.quality - c.quality) * 100;
    const slower = c.wait && up.wait ? up.wait / c.wait : undefined;
    const g = gain < 0.05 ? '+0' : `+${gain < 1 ? gain.toFixed(1) : Math.round(gain)}`;
    return ` · ${up.effort} ${g} pt${slower && slower >= 1.3 ? ` for ${slower < 10 ? slower.toFixed(1).replace(/\.0$/, '') : Math.round(slower)}× the wait` : ''}`;
  }

  /** Instant decision for the live preview: no waiting, nothing recorded. */
  preview(text: string, routeId: string, convo: Conversation, cwd: string, effort?: string): RouteDecision {
    const pins = this.pins(text, routeId, convo, effort);
    if (this.s.routingMode !== 'adaptive') return this.laneDecision(pins, convo);
    this.learner?.sync();
    const reading = this.quickReading(pins.prompt, convo);
    const kw = keywordReading(pins.prompt);
    if (!pins.forced && !pins.effort && reading.source !== 'ai' && this.isFollowUp(pins.prompt, kw, convo)) {
      return { route: convo.lastRoute!, prompt: pins.prompt, reason: 'short follow-up, same model', plain: 'Follow-up, same model', how: 'follow-up' };
    }
    const f = pins.forced?.route;
    const cands = this.rank(reading, pins.prompt, convo, Date.now(), { include: f ? pickId({ harness: f.harness, id: f.model }) : undefined });
    const { pick: top, over } = this.choose(this.pool(cands, pins), reading, pins);
    if (pins.forced) return top ? { ...pins.forced, route: { ...pins.forced.route, effort: top.effort } } : pins.forced;
    if (!top) return routeByRules(pins.prompt, this.s.routes, { previous: convo.lastRoute, sticky: this.s.stickyFollowUps });
    return { route: top.route, prompt: pins.prompt, reason: this.reasonFor(top, reading, cands, over) + (pins.effort ? ' · effort pinned' : ''), plain: plainReason(top, reading, cands, { over, effortPinned: !!pins.effort }), how: 'learned' };
  }

  /** Lane modes: keyword rules (or a pick), with any effort the user asked for. */
  private laneDecision(pins: Pins, convo: Conversation): RouteDecision {
    const d = pins.forced ?? routeByRules(pins.prompt, this.s.routes, { previous: convo.lastRoute, sticky: this.s.stickyFollowUps });
    return pins.effort ? { ...d, route: { ...d.route, effort: pins.effort } } : d;
  }

  // ---------------------------------------------------------------- deciding

  async decide(
    text: string,
    routeId: string,
    convo: Conversation,
    cwd: string,
    opts: { onAi?: () => void; dryRun?: boolean; noAi?: boolean; effort?: string; noExplore?: boolean } = {},
  ): Promise<Decided> {
    const s = this.s;
    const now = Date.now();
    const pins = this.pins(text, routeId, convo, opts.effort);
    const forced = pins.forced;
    const prompt = pins.prompt;
    const store = this.learner;

    // Lane modes: the earlier keyword / classifier routing, without learning.
    if (s.routingMode !== 'adaptive') {
      let d = this.laneDecision(pins, convo);
      if (!forced && s.routingMode === 'ai' && !opts.noAi) {
        opts.onAi?.();
        try {
          const reply = await askClaude(locate('claude', s.claudePath), s.classifierModel, classifierPrompt(prompt, s.routes, convo.lastRoute), cwd, 25000);
          const picked = parseClassifierReply(reply, s.routes);
          if (picked) d = { route: pins.effort ? { ...picked.route, effort: pins.effort } : picked.route, prompt, reason: `AI: ${picked.reason}`, how: 'ai' };
        } catch {
          d = { ...d, reason: `${d.reason} (AI router failed)` };
        }
      }
      this.last = { d };
      return this.last;
    }

    // 1. Read the task.
    const kw = keywordReading(prompt);
    let followUp = !forced && !pins.effort && this.isFollowUp(prompt, kw, convo);
    let reading: Reading = kw;
    // A follow-up or a "think harder" nudge is the same task as before.
    const continues = followUp && looksLikeFollowUp(prompt);
    if (!continues && !pins.nudge) {
      const ctx = this.contextFor(prompt, convo);
      const trivial = trivialReading(prompt);
      const cached = s.rubric === 'ai' ? this.reader.cached(prompt, ctx) : undefined;
      if (trivial) reading = trivial;
      else if (cached) reading = cached;
      else if (s.rubric === 'ai' && !opts.noAi && !forced) {
        opts.onAi?.();
        // A slow reading is not worth holding the prompt for: past READ_WAIT_MS, go with the keywords.
        reading = (await within(this.reader.read(prompt, cwd, ctx), READ_WAIT_MS)) ?? kw;
      }
      // Read as a task of its own, so it isn't a follow-up. Unread, staying put is the best guess.
      if (reading !== kw) followUp = false;
    }
    if ((followUp || pins.nudge) && convo.lastNeeds) reading = { ...kw, needs: convo.lastNeeds };
    const forcedKey = forced ? pickId({ harness: forced.route.harness, id: forced.route.model }) : undefined;
    const rankOpts = { include: forcedKey };

    // 2. Learn from how the previous turn went, before deciding this one. A hand-picked model or
    //    effort is compared as the exact model and effort it will run at.
    let override = false;
    const last = convo.lastTurn;
    if (store && !opts.dryRun && last && !last.resolved) {
      last.resolved = true;
      const pinnedPair = forced || pins.effort ? this.pool(this.rank(reading, prompt, convo, now, rankOpts), pins)[0]?.ckey : undefined;
      const res = nextPromptSignals(last, { text: prompt, words: words(prompt), forcedLane: pinnedPair, now, nudge: pins.nudge });
      this.emitAll(last.rec, res.rewards);
      override = res.override;
    }

    // 3. Rank every model at every effort, and choose.
    store?.sync();
    const cands = this.rank(reading, prompt, convo, now, rankOpts);
    const pool = this.pool(cands, pins);
    let d: RouteDecision;
    let chosen: Candidate | undefined;
    let over: Candidate | undefined;
    if (forced) {
      chosen = pool[0];
      d = chosen
        ? { ...forced, route: { ...forced.route, effort: chosen.effort }, plain: pins.effort || forced.route.effort ? forced.plain : `Your pick · effort chosen to suit the task (${taskPhrase(reading.needs).toLowerCase()})`, reason: forced.route.effort || forced.how === 'picker' && pins.effort ? forced.reason : `${forced.reason} · effort ${chosen.effort}${this.effortNote(chosen, cands)}` }
        : forced;
    } else if (followUp && convo.lastRoute) {
      const lr = convo.lastRoute;
      d = { route: lr, prompt, reason: 'short follow-up, same model', plain: 'Follow-up, same model', how: 'follow-up' };
      chosen = cands.find((c) => c.ckey === pairKey(pickId({ harness: lr.harness, id: lr.model }), lr.effort ?? ''));
    } else if (!pool.length) {
      d = routeByRules(prompt, s.routes, { previous: convo.lastRoute, sticky: s.stickyFollowUps });
    } else {
      const sel = this.choose(pool, reading, pins);
      const top = sel.pick!;
      chosen = top;
      over = sel.over;
      let how: RouteDecision['how'] = 'learned';
      // No trying things out when a mistake would be costly.
      if (s.explore && store && !opts.dryRun && !opts.noExplore && !(reading.needs.risk >= 0.66)) {
        // Thompson sampling. Contenders: true near-ties, plus other models whose gap to the best
        // is within what estimate error could explain (until your outcomes settle it). Quality
        // first: never a model clearly behind on fit.
        const near = pool.filter((c) => c.p >= top.p - EXPLORE_GAP && c.util >= top.util - EXPLORE_FIT_GAP).slice(0, 3);
        const bestPer = pool.filter((c, i) => pool.findIndex((x) => x.key === c.key) === i).slice(0, 5);
        const doubtful = bestPer.filter((c) => c !== top && top.util - c.util < EXPLORE_MAX_GAP && top.util - c.util < EXPLORE_EST_SDS * Math.hypot(top.est, c.est));
        // The top pick plays too, so how often a contender wins depends on how plausible it is.
        // Where a lighter option is good enough, only try others that save usage too.
        const contenders = sel.over ? sel.light.slice(0, 4) : [...new Set([top, ...near, ...doubtful])];
        if (contenders.length > 1 && Math.random() < EXPLORE_RATE) {
          const model = store.lane(V2_KEY);
          const pick = contenders.map((c) => ({ c, draw: model.sample(c.vec, now, FIT_SCALE * c.est) })).sort((x, y) => y.draw - x.draw)[0].c;
          if (pick.ckey !== chosen.ckey) how = 'explore';
          chosen = pick;
        }
      }
      const nm = (c: Candidate) => `${c.info.id} · ${c.effort}`;
      const estLead = chosen.key !== top.key && top.util - chosen.util > EXPLORE_FIT_GAP;
      d = {
        route: chosen.route,
        prompt,
        reason:
          how === 'explore'
            ? estLead
              ? `trying ${nm(chosen)}: ${top.info.id} leads by ${Math.round((top.util - chosen.util) * 100)} pt, mostly on estimates (fit ${pct(chosen.util)} vs ${pct(top.util)})`
              : `near tie with ${nm(top)} · trying ${nm(chosen)} (fit ${pct(chosen.util)} vs ${pct(top.util)})`
            : this.reasonFor(chosen, reading, cands, over) + (pins.effort ? ' · effort pinned' : ''),
        plain: plainReason(chosen, reading, cands, { over: how === 'learned' ? over : undefined, tryingOver: how === 'explore' ? top : undefined, effortPinned: !!pins.effort }),
        how,
      };
    }

    // 4. Record the decision, plus labels from a manual pick.
    let rec: DecisionRecord | undefined;
    const lane = chosen?.ckey;
    if (store && !opts.dryRun && lane) {
      const allowed = cands.filter((c) => !c.overCap);
      // What Auto would pick from fit alone, and with learning: both with the good-enough rule.
      const free: Pins = { prompt };
      const byFit = this.choose(allowed.map((c) => ({ ...c, learned: 0 })).sort((x, y) => y.util - x.util), reading, free).pick ?? cands[0];
      const auto = this.choose(allowed, reading, free).pick ?? cands[0];
      rec = {
        id: randomUUID(),
        ts: now,
        lane,
        how: d.how,
        ruleLane: byFit.ckey,
        autoLane: auto.ckey,
        words: words(prompt).slice(0, 64),
        common: [],
        lanes: Object.fromEntries(cands.map((c) => [c.ckey, c.vec])),
        keys: Object.fromEntries(cands.map((c) => [c.ckey, V2_KEY])),
        probs: Object.fromEntries(allowed.slice(0, 6).map((c) => [c.ckey, +c.p.toFixed(4)])),
      };
      store.append({ type: 'decision', id: rec.id, ts: now, project: projectId(cwd), lane: rec.lane, how: rec.how, ruleLane: rec.ruleLane, autoLane: rec.autoLane, probs: rec.probs });
      if ((forced || pins.effort) && !override) this.emitAll(rec, manualPickSignals(lane, auto.ckey));
    }
    if (!opts.dryRun) convo.lastNeeds = reading.needs;

    // If the model turns out not to be available, the next-best other models, at their best effort.
    const seen = new Set(chosen ? [chosen.key] : []);
    const fallbacks = forced ? [] : pool.filter((c) => !seen.has(c.key) && seen.add(c.key)).map((c) => c.route);
    this.last = { d, rec, reading, cands, over: d.how === 'learned' ? over : undefined, fallbacks, effortPin: pins.effort };
    return this.last;
  }

  // ---------------------------------------------------------------- comparing

  /**
   * The strongest other model for a /compare: the best option on a different model, preferring
   * the other harness when it is within 5 points, since that is the comparison benchmarks say least about.
   */
  challenger(dec: Decided): Candidate | undefined {
    const r = dec.d.route;
    const mine = pickId({ harness: r.harness, id: r.model });
    const pool = (dec.cands ?? []).filter((c) => c.key !== mine && (dec.effortPin ? c.effort === nearestEffort(c.info, dec.effortPin) : !c.overCap));
    const best = pool[0];
    const other = pool.find((c) => c.info.harness !== r.harness);
    return other && best && other.util >= best.util - 0.05 ? other : best;
  }

  /** Run two options on the same prompt, read-only, at the same time. */
  runCompare(
    dec: Decided,
    challenger: Candidate,
    convo: Conversation,
    cwd: string,
    onA: (e: AgentEvent) => void,
    onB: (e: AgentEvent) => void,
  ): { handle: RunHandle; finished: Promise<Compare> } {
    const s = this.s;
    const a: CompareSide = { route: dec.d.route, ckey: dec.rec?.lane, reason: dec.d.reason, finalText: '', failed: false };
    const b: CompareSide = {
      route: challenger.route,
      ckey: challenger.ckey,
      reason: `fit ${pct(challenger.util)}${dec.cands?.[0] ? ` vs ${pct(dec.cands.find((c) => c.ckey === a.ckey)?.util ?? dec.cands[0].util)}` : ''}`,
      finalText: '',
      failed: false,
    };
    const cmp: Compare = { id: randomUUID(), prompt: dec.d.prompt, a, b, rec: dec.rec, turnsBefore: convo.turns.length, aborted: false };
    const sameHarness = a.route.harness === b.route.harness;
    const handles: RunHandle[] = [];
    const run = (side: CompareSide, onEvent: (e: AgentEvent) => void, fresh: boolean) =>
      new Promise<void>((resolve) => {
        const h = side.route.harness;
        // A fresh session gets the whole chat as context; a resumed one only what it missed.
        const view = fresh ? Object.assign(Object.create(Object.getPrototypeOf(convo)), convo, { sessions: {} }) : convo;
        const prompt = `${COMPARE_NOTE}\n\n${view.promptFor(h, cmp.prompt, true)}`;
        const relay = (e: AgentEvent) => {
          if (e.kind === 'session') side.sessionId = e.sessionId;
          if (e.kind === 'done') {
            side.finalText = e.finalText;
            side.total = e.total;
          }
          if (e.kind === 'error') {
            if (cmp.aborted) e = { kind: 'error', text: 'Stopped.' };
            else side.failed = true;
          }
          onEvent(e);
        };
        try {
          const opts = { prompt, model: side.route.model, effort: side.route.effort, cwd, sessionId: fresh ? undefined : convo.sessionId(h), totalBefore: fresh ? undefined : convo.sessionTotal(h), onEvent: relay };
          const handle =
            h === 'claude'
              ? runClaude({ bin: locate('claude', s.claudePath), permissionMode: 'plan' }, opts)
              : runCodex({ bin: locate('codex', s.codexPath), sandbox: 'read-only' }, opts);
          handles.push(handle);
          handle.done.then(() => resolve());
        } catch (e: any) {
          relay({ kind: 'error', text: e?.message ?? String(e) });
          relay({ kind: 'done', finalText: '' });
          resolve();
        }
      });
    const finished = Promise.all([run(a, onA, false), run(b, onB, sameHarness)]).then(() => {
      // Until the user picks, the first answer is the chat's answer.
      convo.record(a.route.harness, a.sessionId, a.route, cmp.prompt, a.finalText, a.total);
      if (!sameHarness && b.sessionId) convo.sessions[b.route.harness] = { id: b.sessionId, seen: cmp.turnsBefore, total: b.total };
      if (dec.rec) convo.lastTurn = { rec: dec.rec, endedAt: Date.now(), aborted: cmp.aborted, failed: a.failed, resolved: false, rated: false };
      return cmp;
    });
    const handle: RunHandle = {
      done: finished.then(() => undefined),
      cancel: () => {
        cmp.aborted = true;
        handles.forEach((h) => h.cancel());
      },
    };
    return { handle, finished };
  }

  /**
   * The user's verdict on a /compare: the strongest label there is, since both answered the
   * same prompt. Picking the second answer makes it the chat's answer, and its model the one
   * the chat continues on.
   */
  resolveCompare(cmp: Compare, convo: Conversation, which: 'a' | 'b' | 'tie'): boolean {
    if (cmp.picked || cmp.aborted) return false;
    cmp.picked = which;
    const rec = cmp.rec;
    if (which === 'b') {
      const b = cmp.b;
      const reply = convo.turns[cmp.turnsBefore + 1];
      if (reply) {
        reply.text = b.finalText || '(no reply)';
        reply.by = b.route.label;
      }
      const ah = cmp.a.route.harness;
      if (ah !== b.route.harness && cmp.a.sessionId) convo.sessions[ah] = { id: cmp.a.sessionId, seen: cmp.turnsBefore, total: cmp.a.total };
      if (b.sessionId) convo.sessions[b.route.harness as HarnessId] = { id: b.sessionId, seen: convo.turns.length, total: b.total };
      convo.lastRoute = b.route;
    }
    if (rec && cmp.a.ckey && cmp.b.ckey && rec.lanes[cmp.b.ckey] && which !== 'tie') {
      const [win, lose] = which === 'a' ? [cmp.a.ckey, cmp.b.ckey] : [cmp.b.ckey, cmp.a.ckey];
      this.emitAll(rec, [
        { lane: win, good: true, weight: 1, signal: 'compare-win' },
        { lane: lose, good: false, weight: 1, signal: 'compare-lose' },
      ]);
      this.rated.add(rec.id);
      if (convo.lastTurn?.rec.id === rec.id) convo.lastTurn = { ...convo.lastTurn, rec: { ...rec, lane: win }, rated: true };
    }
    return true;
  }

  private emitAll(rec: DecisionRecord, specs: RewardSpec[]) {
    const store = this.learner;
    if (!store || !specs.length) return;
    const ts = Date.now();
    for (const sp of specs) {
      if (!rec.keys[sp.lane]) continue;
      const x = [...rec.common, ...(rec.lanes[sp.lane] ?? [])];
      store.append({
        type: 'reward',
        ts,
        decision: rec.id,
        lane: sp.lane,
        key: rec.keys[sp.lane],
        x: sp.effortOnly ? x.filter(([i]) => isEffortFeature(i)) : x,
        good: sp.good,
        weight: sp.weight,
        signal: sp.signal,
      });
    }
    store.sync();
  }

  /** Explicit feedback. Rates `rec`, or the chat's last turn. One rating per turn. */
  rate(convo: Conversation, good: boolean, rec?: DecisionRecord): boolean {
    const target = rec ?? convo.lastTurn?.rec;
    if (!target || this.rated.has(target.id) || !this.learner) return false;
    if (convo.lastTurn?.rec.id === target.id && convo.lastTurn.rated) return false;
    this.rated.add(target.id);
    this.emitAll(target, [{ lane: target.lane, good, weight: 1, signal: 'rating' }]);
    if (convo.lastTurn?.rec.id === target.id) convo.lastTurn.rated = true;
    return true;
  }

  /** Lane ids for stats, with labels: every model in adaptive mode. */
  laneInfo(): { id: string; label: string; harness: string; model: string }[] {
    return allModels().map((m) => ({ id: pickId(m), label: m.label, harness: m.harness, model: m.id }));
  }

  stats(): Stats | undefined {
    const store = this.learner;
    if (!store) return undefined;
    // Stats are per model; Auto learns per model and effort.
    const events = store.readEvents().map((e: any) =>
      e.type === 'decision'
        ? { ...e, lane: modelKeyOf(e.lane), ruleLane: modelKeyOf(e.ruleLane), autoLane: modelKeyOf(e.autoLane) }
        : e.type === 'reward'
          ? { ...e, lane: modelKeyOf(e.lane) }
          : e,
    );
    return computeStats(events, this.laneInfo().map((l) => l.id));
  }

  forget() {
    this.learner?.forget();
    this.rated.clear();
    this.last = undefined;
  }

  // ---------------------------------------------------------------- running

  /**
   * Run one turn, record it in the chat, and note how it ended. If the model turns out not to
   * be available to you (plan, credits, access) before it says anything, it is set aside for a
   * week and the turn moves to the next-best model.
   */
  runTurn(dec: Decided, convo: Conversation, cwd: string, onEvent: (e: AgentEvent) => void): Turn {
    const s = this.s;
    const { d } = dec;
    let rec = dec.rec;
    let aborted = false;
    let current: RunHandle | undefined;
    const handle: RunHandle = {
      done: Promise.resolve(),
      cancel: () => {
        aborted = true;
        current?.cancel();
      },
    };

    const attempt = (route: Route) =>
      new Promise<{ finalText: string; failed: boolean; output: boolean; errorText: string; held: AgentEvent[]; save: () => void }>((resolve) => {
        const harness = route.harness;
        const prompt = convo.promptFor(harness, d.prompt, s.shareContextAcrossHarnesses);
        let sessionId = convo.sessionId(harness);
        let finalText = '';
        let total: Tokens | undefined;
        let failed = false;
        let tools = false;
        let textOut = '';
        let errorText = '';
        let stopShown = false;
        // Hold back the ending until we know whether we're moving to another model.
        const held: AgentEvent[] = [];
        const relay = (e: AgentEvent) => {
          if (e.kind === 'session') sessionId = e.sessionId;
          if (e.kind === 'tool') tools = true;
          if (e.kind === 'text') textOut = e.append ? textOut + e.text : e.text;
          if (e.kind === 'done') {
            finalText = e.finalText;
            total = e.total;
            held.push(e);
            return;
          }
          if (e.kind === 'error') {
            if (aborted || e.text === 'Stopped.') {
              if (stopShown) return;
              stopShown = true;
              e = { kind: 'error', text: 'Stopped.' };
            } else {
              failed = true;
              errorText += e.text + '\n';
              held.push(e);
              return;
            }
          }
          onEvent(e);
        };
        try {
          const opts = { prompt, model: route.model, effort: route.effort, cwd, sessionId, totalBefore: convo.sessionTotal(harness), onEvent: relay };
          current =
            harness === 'claude'
              ? runClaude({ bin: locate('claude', s.claudePath), permissionMode: s.claudePermissionMode }, opts)
              : runCodex({ bin: locate('codex', s.codexPath), sandbox: s.codexSandbox }, opts);
          if (aborted) current.cancel();
        } catch (e: any) {
          relay({ kind: 'error', text: e?.message ?? String(e) });
          relay({ kind: 'done', finalText: '' });
          current = undefined;
        }
        (current?.done ?? Promise.resolve()).then(() =>
          resolve({
            finalText,
            failed,
            // Real work happened, beyond the harness relaying an access error as text.
            output: tools || (textOut.trim() !== '' && !(textOut.length < 600 && UNAVAILABLE_RE.test(textOut))),
            errorText,
            held,
            save: () => convo.record(harness, sessionId, route, d.prompt, finalText, total),
          }),
        );
      });

    const finished = (async () => {
      let route = d.route;
      const tried = new Set<string>();
      for (;;) {
        const key = pickId({ harness: route.harness, id: route.model });
        tried.add(key);
        const r = await attempt(route);
        const unavailable = r.failed && !r.output && !aborted && UNAVAILABLE_RE.test(r.errorText);
        if (unavailable) this.setUnavailable(key, r.errorText.trim().split('\n')[0]);
        else if (!r.failed && (d.how === 'picker' || d.how === 'override')) this.setUnavailable(key); // a hand-picked model that works is usable again
        const next = unavailable && d.how !== 'picker' && d.how !== 'override' ? dec.fallbacks?.find((f) => !tried.has(pickId({ harness: f.harness, id: f.model }))) : undefined;
        if (next && tried.size < 4) {
          const why = r.errorText.trim().split('\n')[0].replace(/https?:\/\/\S+/g, '').split(/\.\s/)[0].slice(0, 80);
          onEvent({
            kind: 'notice',
            text: `${route.model} isn't available to you (${why}). Auto will skip it for a week. Moving to ${next.model}${next.effort ? ' · ' + next.effort : ''}.`,
          });
          const nextKey = pairKey(pickId({ harness: next.harness, id: next.model }), next.effort ?? '');
          if (rec && rec.lanes[nextKey]) rec = { ...rec, lane: nextKey };
          route = next;
          continue;
        }
        r.save();
        r.held.forEach(onEvent);
        if (unavailable && (d.how === 'picker' || d.how === 'override'))
          onEvent({ kind: 'notice', text: `Auto will skip ${route.model} for a week. Pick it again by hand any time to retry it.` });
        if (rec) {
          convo.lastTurn = { rec, endedAt: Date.now(), aborted, failed: r.failed && !unavailable, resolved: false, rated: this.rated.has(rec.id) };
          if (!unavailable) this.emitAll(rec, endSignals(rec.lane, aborted, r.failed));
        } else {
          convo.lastTurn = undefined;
        }
        return { finalText: r.finalText, failed: r.failed || aborted, aborted };
      }
    })();
    handle.done = finished.then(() => undefined);
    return { handle, finished };
  }
}
