import { HarnessId } from './harness/types';
import { findModel, normEffort, routeForModel } from './models';

export interface Route {
  id: string;
  label: string;
  harness: HarnessId;
  model: string;
  effort?: string;
  description?: string;
  keywords?: string[];
}

export interface RouteDecision {
  route: Route;
  /** Prompt with any @override prefix removed. */
  prompt: string;
  /** Why this route was chosen, shown under the reply. */
  reason: string;
  /** The same in plain words, for the turn header. */
  plain?: string;
  how: 'override' | 'picker' | 'rules' | 'ai' | 'follow-up' | 'default' | 'learned' | 'explore';
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches a keyword as a whole word/phrase, so "ui" does not match "build". */
function keywordRegex(kw: string): RegExp {
  const k = kw.toLowerCase();
  // Let plain words match their plurals too ("chart" matches "charts").
  const plural = /[a-z]$/.test(k) ? '(?:e?s)?' : '';
  // A keyword that starts with punctuation (".css") may follow a word: "styles.css".
  const before = /^\w/.test(k) ? '(?<![\\w])' : '';
  return new RegExp(`${before}${escapeRe(k)}${plural}(?![\\w])`, 'g');
}

export interface ScoredRoute {
  route: Route;
  score: number;
  hits: string[];
}

export function scoreRoutes(prompt: string, routes: Route[]): ScoredRoute[] {
  const text = prompt.toLowerCase();
  return routes.map((route) => {
    let score = 0;
    const hits: string[] = [];
    for (const kw of route.keywords ?? []) {
      const n = text.match(keywordRegex(kw))?.length ?? 0;
      if (n > 0) {
        // Multi-word phrases are stronger signals than single words.
        score += (kw.includes(' ') ? 2 : 1) * Math.min(n, 3);
        hits.push(kw);
      }
    }
    return { route, score, hits };
  });
}

/**
 * `@codex fix the navbar` / `@visual ...` / `@claude ...` force a route.
 * `@claude` and `@codex` pick the first route on that harness.
 * `@terra`, `@haiku`, `@gpt-6.2-sol`… pick any model either harness offers.
 */
export function parseOverride(prompt: string, routes: Route[]): { route: Route; prompt: string } | undefined {
  const m = /^\s*@([\w.-]+?)(?::([\w-]+))?(?=[\s:]|$):?\s*/.exec(prompt);
  if (!m) return undefined;
  const found = findOverride(m[1].toLowerCase(), prompt.slice(m[0].length), routes);
  if (!found) return undefined;
  const effort = normEffort(m[2]);
  return effort ? { route: { ...found.route, effort }, prompt: found.prompt } : found;
}

/**
 * A standalone `!high` (or `!low`, `!medium`, `!xhigh`, `!max`) anywhere in a prompt pins the
 * effort for that prompt, whichever model runs it.
 */
export function parseEffortPin(prompt: string): { prompt: string; effort?: string } {
  const re = /(^|\s)!(low|med|medium|high|xhigh|x-high|max)(?=\s|$)/i;
  const m = re.exec(prompt);
  if (!m) return { prompt };
  return { prompt: (prompt.slice(0, m.index) + m[1] + prompt.slice(m.index + m[0].length)).replace(/\s{2,}/g, ' ').trim(), effort: normEffort(m[2]) };
}

function findOverride(tag: string, rest: string, routes: Route[]): { route: Route; prompt: string } | undefined {
  const byId = routes.find((r) => r.id.toLowerCase() === tag);
  if (byId) return { route: byId, prompt: rest };
  const byModel = routes.find((r) => r.model.toLowerCase() === tag || r.model.toLowerCase().endsWith('-' + tag));
  if (byModel) return { route: byModel, prompt: rest };
  if (tag === 'claude' || tag === 'codex') {
    const byHarness = routes.find((r) => r.harness === tag);
    if (byHarness) return { route: byHarness, prompt: rest };
    // No route configured for it: make an ad-hoc one with the harness's own default model.
    return {
      route: { id: tag, label: tag === 'claude' ? 'Claude Code' : 'Codex', harness: tag, model: '' },
      prompt: rest,
    };
  }
  const model = findModel(tag);
  if (model) return { route: routeForModel(model.harness, model.id, routes), prompt: rest };
  return undefined;
}

const FOLLOW_UP_MAX_WORDS = 8;

/** Rule-based routing. Pure and synchronous, so the panel can preview it while you type. */
export function routeByRules(
  rawPrompt: string,
  routes: Route[],
  opts: { previous?: Route; sticky: boolean },
): RouteDecision {
  const override = parseOverride(rawPrompt, routes);
  if (override) {
    const tag = /^\s*(@[\w.-]+)/.exec(rawPrompt)?.[1] ?? `@${override.route.id}`;
    return { route: override.route, prompt: override.prompt, reason: tag, how: 'override' };
  }
  const scored = scoreRoutes(rawPrompt, routes).sort((a, b) => b.score - a.score);
  const best = scored[0];
  const tie = scored.length > 1 && scored[1].score === best.score;

  if (!best || best.score === 0) {
    const words = rawPrompt.trim().split(/\s+/).filter(Boolean).length;
    if (opts.sticky && opts.previous && words <= FOLLOW_UP_MAX_WORDS) {
      return { route: opts.previous, prompt: rawPrompt, reason: 'short follow-up, kept previous route', how: 'follow-up' };
    }
    return { route: routes[0], prompt: rawPrompt, reason: 'no keyword matched, default route', how: 'default' };
  }
  if (tie) {
    // On a tie prefer staying put, then the default (first) route.
    const tied = scored.filter((s) => s.score === best.score);
    const keep = tied.find((s) => s.route.id === opts.previous?.id) ?? tied.find((s) => s.route.id === routes[0].id) ?? tied[0];
    return { route: keep.route, prompt: rawPrompt, reason: `tie, matched ${keep.hits.slice(0, 4).join(', ')}`, how: 'rules' };
  }
  return { route: best.route, prompt: rawPrompt, reason: `matched ${best.hits.slice(0, 4).join(', ')}`, how: 'rules' };
}

/** Prompt for the optional AI classifier. Asks for one JSON object and nothing else. */
export function classifierPrompt(prompt: string, routes: Route[], previous?: Route): string {
  const lines = routes.map((r) => `- "${r.id}": ${r.label} (${r.harness} / ${r.model}). ${r.description ?? ''}`);
  return [
    'You are a router. Pick the single best route for the user request below.',
    'Routes:',
    ...lines,
    previous ? `The previous request in this chat went to "${previous.id}"; prefer it for follow-ups that continue that work.` : '',
    'Reply with ONLY a JSON object, no code fence: {"route": "<id>", "reason": "<at most 8 words>"}',
    '',
    '<request>',
    prompt.slice(0, 6000),
    '</request>',
  ].join('\n');
}

export function parseClassifierReply(reply: string, routes: Route[]): { route: Route; reason: string } | undefined {
  const m = /\{[\s\S]*?\}/.exec(reply);
  if (!m) return undefined;
  try {
    const obj = JSON.parse(m[0]) as { route?: string; reason?: string };
    const route = routes.find((r) => r.id === obj.route);
    return route ? { route, reason: obj.reason ?? '' } : undefined;
  } catch {
    return undefined;
  }
}
