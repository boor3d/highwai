/**
 * Turns what the user does next into labeled outcomes. Most trusted first:
 *   rating          explicit + / −                                   weight 1.0
 *   redo-elsewhere  re-asks the same thing on a different model or effort, or says "think harder"
 *                                                                    1.0 (bad), plus 0.6 (good) for the new one
 *   aborted         stopped the run                                  0.7
 *   reply           "no, that's wrong" / "thanks, works"             0.6
 *   re-ask          asks nearly the same thing again                 0.5
 *   error           the harness failed                               0.4
 *   manual-pick     forced a lane auto would not have picked         0.5 (good) / 0.3 (bad for auto's pick)
 *   moved-on        next prompt is about something else              0.25
 */
import { jaccard, Vec } from './features';

export interface DecisionRecord {
  id: string;
  ts: number;
  lane: string;
  how: string;
  ruleLane: string;
  autoLane: string;
  /** Prompt words, kept in the local chat file for similarity checks; not in the learning log. */
  words: string[];
  common: Vec;
  lanes: Record<string, Vec>;
  keys: Record<string, string>;
  probs: Record<string, number>;
}

export interface LastTurn {
  rec: DecisionRecord;
  endedAt: number;
  aborted: boolean;
  failed: boolean;
  resolved: boolean;
  rated: boolean;
}

export interface RewardSpec {
  lane: string;
  good: boolean;
  weight: number;
  signal: string;
  /** Teach only the effort features: the same model ran at another effort. */
  effortOnly?: boolean;
}

export const NEGATIVE =
  /^\s*(no\b|nope\b|wrong\b|that'?s (not|wrong|incorrect)|not (right|what i|quite)|still (broken|failing|wrong|not|doesn'?t|the same)|(it |this |that )?(doesn'?t|didn'?t|does not|did not) work|(it'?s|is) (broken|wrong)|revert\b|undo\b|try again|that broke|you broke)/i;
export const POSITIVE =
  /^\s*(thanks|thank you|thx|great|perfect|nice|awesome|excellent|it works|that works|works now|lgtm|looks good|ship it|good job|well done)\b/i;

const RECENT_MS = 20 * 60 * 1000;

/** Outcome of a turn that just ended. */
export function endSignals(lane: string, aborted: boolean, failed: boolean): RewardSpec[] {
  if (aborted) return [{ lane, good: false, weight: 0.7, signal: 'aborted' }];
  if (failed) return [{ lane, good: false, weight: 0.4, signal: 'error' }];
  return [];
}

/**
 * Judge the previous turn by the prompt that follows it.
 * `forcedLane` is set when the new prompt picks its lane by @prefix or picker.
 */
export function nextPromptSignals(
  last: LastTurn,
  next: { text: string; words: string[]; forcedLane?: string; now: number; nudge?: boolean },
): { rewards: RewardSpec[]; override: boolean } {
  const lane = last.rec.lane;
  const recent = next.now - last.endedAt < RECENT_MS;
  const sim = jaccard(next.words, last.rec.words);
  const switched = !!next.forcedLane && next.forcedLane !== lane;

  // Redo on another lane: the strongest implicit signal, and a counterfactual label for the new lane.
  // Either the same request again (similar words) or a bare "@codex try again" (almost no words).
  const typedWords = next.text.trim().split(/\s+/).filter(Boolean).length;
  if (switched && recent && (sim >= 0.3 || typedWords <= 3 || next.nudge)) {
    // Same model at another effort: purely an effort lesson, so both sides weigh the same and the
    // model itself is neither blamed nor credited.
    const sameModel = next.forcedLane!.replace(/@[\w-]+$/, '') === lane.replace(/@[\w-]+$/, '');
    // It is taught through the effort features only, as a clean contrast between the two levels.
    const rewards: RewardSpec[] = [{ lane: next.forcedLane!, good: true, weight: sameModel ? 1 : 0.6, signal: 'redo-target', effortOnly: sameModel }];
    if (!last.aborted && !last.failed && !last.rated) rewards.unshift({ lane, good: false, weight: 1, signal: 'redo-elsewhere', effortOnly: sameModel });
    return { rewards, override: true };
  }
  // Already judged: an explicit rating wins, an abort/error was already counted.
  if (last.rated || last.aborted || last.failed) return { rewards: [], override: false };

  if (NEGATIVE.test(next.text)) return { rewards: [{ lane, good: false, weight: 0.6, signal: 'negative-reply' }], override: false };
  if (POSITIVE.test(next.text)) return { rewards: [{ lane, good: true, weight: 0.6, signal: 'positive-reply' }], override: false };
  if (!next.forcedLane && recent && sim >= 0.6) return { rewards: [{ lane, good: false, weight: 0.5, signal: 're-ask' }], override: false };
  return { rewards: [{ lane, good: true, weight: 0.25, signal: 'moved-on' }], override: false };
}

/** A forced lane is itself a label: the user knows where this prompt belongs. */
export function manualPickSignals(forcedLane: string, autoLane: string): RewardSpec[] {
  if (forcedLane === autoLane) return [{ lane: forcedLane, good: true, weight: 0.15, signal: 'manual-confirm' }];
  // Auto's model at another effort: an effort preference only.
  const sameModel = forcedLane.replace(/@[\w-]+$/, '') === autoLane.replace(/@[\w-]+$/, '');
  return [
    { lane: forcedLane, good: true, weight: sameModel ? 0.4 : 0.5, signal: 'manual-pick', effortOnly: sameModel },
    { lane: autoLane, good: false, weight: sameModel ? 0.4 : 0.3, signal: 'manual-pick-other', effortOnly: sameModel },
  ];
}
