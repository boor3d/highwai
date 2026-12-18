import { HarnessId, Tokens } from './harness/types';
import { LastTurn } from './learn/feedback';
import type { Needs } from './rubric';
import { Route } from './router';

interface Turn {
  role: 'user' | 'assistant';
  text: string;
  by?: string;
}

const PER_TURN = 3000;
const TOTAL = 16000;

/**
 * One chat in the panel. Each harness keeps its own native session (resumed with
 * --resume / `exec resume`); `seen` records how many turns that session already has,
 * so when the route switches harness we can hand over just the turns it missed.
 */
export class Conversation {
  turns: Turn[] = [];
  sessions: Partial<Record<HarnessId, { id: string; seen: number; total?: Tokens }>> = {};
  lastRoute?: Route;
  /** The latest turn, waiting to be judged by what the user does next. */
  lastTurn?: LastTurn;
  /** What the last prompt needed, so a short follow-up can inherit it. */
  lastNeeds?: Needs;

  static fromJSON(o: any): Conversation {
    const c = new Conversation();
    if (Array.isArray(o?.turns)) c.turns = o.turns;
    if (o?.sessions && typeof o.sessions === 'object') c.sessions = o.sessions;
    c.lastRoute = o?.lastRoute;
    if (o?.lastTurn?.rec?.id) c.lastTurn = o.lastTurn;
    if (o?.lastNeeds) c.lastNeeds = o.lastNeeds;
    return c;
  }

  sessionId(h: HarnessId): string | undefined {
    return this.sessions[h]?.id;
  }

  sessionTotal(h: HarnessId): Tokens | undefined {
    return this.sessions[h]?.total;
  }

  promptFor(h: HarnessId, prompt: string, shareContext: boolean): string {
    const seen = this.sessions[h]?.seen ?? 0;
    const missed = this.turns.slice(seen);
    if (!shareContext || missed.length === 0) return prompt;

    const lines: string[] = [];
    let budget = TOTAL;
    for (let i = missed.length - 1; i >= 0 && budget > 0; i--) {
      const t = missed[i];
      let body = t.text.length > PER_TURN ? t.text.slice(0, PER_TURN) + ' …' : t.text;
      body = body.slice(0, budget);
      budget -= body.length;
      lines.unshift(`${t.role === 'user' ? 'User' : `Assistant (${t.by ?? 'another agent'})`}: ${body}`);
    }
    return [
      'Earlier turns of this chat were handled by a different coding agent, so they are not in your history.',
      'Here they are for context. Files they changed are already changed on disk.',
      '<previous_turns>',
      lines.join('\n\n'),
      '</previous_turns>',
      '',
      prompt,
    ].join('\n');
  }

  record(h: HarnessId, sessionId: string | undefined, route: Route, prompt: string, reply: string, total?: Tokens) {
    this.turns.push({ role: 'user', text: prompt });
    this.turns.push({ role: 'assistant', text: reply || '(no reply)', by: `${route.label}` });
    if (sessionId) this.sessions[h] = { id: sessionId, seen: this.turns.length, total };
    this.lastRoute = route;
  }
}
