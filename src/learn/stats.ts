import { DecisionEvent, LearnEvent, RewardEvent } from './store';

/** Outcome signals (what happened after a turn), as opposed to preference labels from manual picks. */
const OUTCOME = new Set(['rating', 'redo-elsewhere', 'aborted', 'error', 'negative-reply', 'positive-reply', 're-ask', 'moved-on', 'compare-win', 'compare-lose']);

export interface LaneStats {
  lane: string;
  turns: number;
  good: number; // weighted
  bad: number; // weighted
  ratedUp: number;
  ratedDown: number;
  aborted: number;
  redone: number;
}

export interface Stats {
  since?: number;
  decisions: number;
  rewards: number;
  ratings: number;
  overrides: number;
  manualPicks: number;
  aiCalls: number;
  explorations: number;
  /** /compare verdicts. */
  compares: number;
  lanes: LaneStats[];
  /** Decisions where the learned policy chose differently from the keyword rules. */
  departures: { count: number; good: number; bad: number; judged: number };
  recent: { days: number; decisions: number; goodRate?: number };
}

export function computeStats(events: LearnEvent[], laneOrder: string[]): Stats {
  const decisions = events.filter((e): e is DecisionEvent => e.type === 'decision');
  const rewards = events.filter((e): e is RewardEvent => e.type === 'reward');
  const lanes = new Map<string, LaneStats>();
  const L = (id: string) => {
    let s = lanes.get(id);
    if (!s) {
      s = { lane: id, turns: 0, good: 0, bad: 0, ratedUp: 0, ratedDown: 0, aborted: 0, redone: 0 };
      lanes.set(id, s);
    }
    return s;
  };
  laneOrder.forEach(L);

  for (const d of decisions) L(d.lane).turns++;
  const laneOfDecision = new Map(decisions.map((d) => [d.id, d.lane]));
  const byDecision = new Map<string, { good: number; bad: number }>();
  for (const r of rewards) {
    if (!OUTCOME.has(r.signal)) continue;
    const s = L(r.lane);
    const compared = r.signal === 'compare-win' || r.signal === 'compare-lose';
    // The second answer of a /compare is a turn of its own.
    if (compared && laneOfDecision.get(r.decision) !== r.lane) s.turns++;
    if (r.good) s.good += r.weight;
    else s.bad += r.weight;
    if (r.signal === 'rating') r.good ? s.ratedUp++ : s.ratedDown++;
    if (r.signal === 'aborted') s.aborted++;
    if (r.signal === 'redo-elsewhere') s.redone++;
    // A compare judges two models against each other, not whether the turn went well.
    if (!compared && laneOfDecision.get(r.decision) === r.lane) {
      const o = byDecision.get(r.decision) ?? { good: 0, bad: 0 };
      if (r.good) o.good += r.weight;
      else o.bad += r.weight;
      byDecision.set(r.decision, o);
    }
  }

  const departures = { count: 0, good: 0, bad: 0, judged: 0 };
  for (const d of decisions) {
    if (!['learned', 'explore', 'ai'].includes(d.how) || d.lane === d.ruleLane) continue;
    departures.count++;
    const o = byDecision.get(d.id);
    if (!o) continue;
    departures.judged++;
    if (o.good >= o.bad) departures.good++;
    else departures.bad++;
  }

  const days = 7;
  const cutoff = Date.now() - days * 86400000;
  const recentDecisions = decisions.filter((d) => d.ts >= cutoff);
  let g = 0;
  let b = 0;
  for (const d of recentDecisions) {
    const o = byDecision.get(d.id);
    if (!o) continue;
    if (o.good >= o.bad) g++;
    else b++;
  }

  return {
    since: events[0]?.ts,
    decisions: decisions.length,
    rewards: rewards.length,
    ratings: rewards.filter((r) => r.signal === 'rating').length,
    overrides: rewards.filter((r) => r.signal === 'redo-target').length,
    manualPicks: rewards.filter((r) => r.signal === 'manual-pick').length,
    aiCalls: decisions.filter((d) => d.how === 'ai').length,
    explorations: decisions.filter((d) => d.how === 'explore').length,
    compares: rewards.filter((r) => r.signal === 'compare-win').length,
    lanes: [...lanes.values()],
    departures,
    recent: { days, decisions: recentDecisions.length, goodRate: g + b ? g / (g + b) : undefined },
  };
}
