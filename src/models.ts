/**
 * Every model you can pick by hand, on both harnesses.
 * Claude's are its CLI aliases. Codex's come from the list the Codex CLI itself keeps
 * (~/.codex/models_cache.json), so new Codex models show up without a highwAI update.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarnessId } from './harness/types';
import type { Route } from './router';

export interface ModelInfo {
  harness: HarnessId;
  /** What goes to --model / -m. */
  id: string;
  label: string;
  description: string;
  /** Reasoning effort levels the model accepts, lowest first. */
  efforts: string[];
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const CLAUDE: ModelInfo[] = [
  { harness: 'claude' as const, id: 'fable', label: 'Claude Fable', description: 'Most capable Claude model (needs usage credits on some plans)' },
  { harness: 'claude' as const, id: 'opus', label: 'Claude Opus', description: 'Deep coding and reasoning' },
  { harness: 'claude' as const, id: 'sonnet', label: 'Claude Sonnet', description: 'Fast, capable everyday model' },
  { harness: 'claude' as const, id: 'haiku', label: 'Claude Haiku', description: 'Fastest and lightest' },
].map((m) => ({ ...m, efforts: EFFORTS }));

/** Used when the Codex CLI has not written its model list yet. */
const CODEX_FALLBACK: ModelInfo[] = [
  ['gpt-6.3-astra', 'GPT-6.3-Astra', 'Most capable Codex model'],
  ['gpt-6.2-astra', 'GPT-6.2-Astra', 'Previous generation, complex coding and professional work'],
  ['gpt-6.2-sol', 'GPT-6.2-Sol', 'Fast, go-to model for coding and everyday work'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'Visual understanding and computer use'],
  ['gpt-6.1-sol', 'GPT-6.1-Sol', 'Previous generation, coding and everyday work'],
  ['gpt-6-astra', 'GPT-6-Astra', 'Previous generation, complex coding'],
  ['gpt-6-sol', 'GPT-6-Sol', 'Legacy, coding and everyday work'],
  ['gpt-6-luna', 'GPT-6-Luna', 'Fast and affordable, easier tasks'],
  ['gpt-5.6-luna', 'GPT-5.6-Luna', 'Legacy fast model for simpler tasks'],
].map(([id, label, description]) => ({ harness: 'codex' as const, id, label, description, efforts: EFFORTS }));

let codexCache: { at: number; list: ModelInfo[] } | undefined;

export function codexModels(): ModelInfo[] {
  if (codexCache && Date.now() - codexCache.at < 60_000) return codexCache.list;
  let list = CODEX_FALLBACK;
  try {
    const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const found = (Array.isArray(raw?.models) ? raw.models : [])
      .filter((m: any) => typeof m?.slug === 'string' && m.visibility !== 'hide')
      .sort((a: any, b: any) => (a.priority ?? 99) - (b.priority ?? 99))
      .map((m: any) => ({
        harness: 'codex' as const,
        id: m.slug,
        label: String(m.display_name || m.slug),
        description: String(m.description || '').replace(/\.$/, ''),
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((x: any) => String(x?.effort ?? x)).filter((x: string) => EFFORTS.includes(x))
          : EFFORTS,
      }));
    if (found.length) list = found;
  } catch {
    /* no cache yet: use the fallback */
  }
  codexCache = { at: Date.now(), list };
  return list;
}

export const allModels = (): ModelInfo[] => [...CLAUDE, ...codexModels()];

/** The picker's value for a model: "codex:gpt-6.1-terra". */
export const pickId = (m: { harness: HarnessId; id: string }) => `${m.harness}:${m.id}`;

/** A model at one effort, as Auto ranks and learns it: "codex:gpt-6.3-astra@high". */
export const pairKey = (modelKey: string, effort: string) => `${modelKey}@${effort}`;
/** "codex:gpt-6.3-astra@high" → "codex:gpt-6.3-astra". */
export const modelKeyOf = (key: string) => key.replace(/@[\w-]+$/, '');

/** Typed effort names, including a few spellings people use. */
export function normEffort(e: string | undefined): string | undefined {
  const t = (e ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const map: Record<string, string> = { low: 'low', lo: 'low', medium: 'medium', med: 'medium', mid: 'medium', high: 'high', hi: 'high', xhigh: 'xhigh', extrahigh: 'xhigh', veryhigh: 'xhigh', max: 'max', maximum: 'max' };
  return map[t];
}

/** The level a model actually accepts nearest to `effort`: at or below it, else the lowest above. */
export function nearestEffort(m: ModelInfo, effort: string): string {
  if (m.efforts.includes(effort)) return effort;
  const at = EFFORTS.indexOf(effort);
  const below = m.efforts.filter((e) => EFFORTS.indexOf(e) <= at);
  return below[below.length - 1] ?? m.efforts[0] ?? effort;
}

/** One level up from `effort` that the model accepts, or the same level at the top. */
export function effortUp(m: ModelInfo | undefined, effort: string | undefined): string {
  const list = m?.efforts.length ? m.efforts : EFFORTS;
  const i = list.indexOf(effort ?? 'medium');
  return list[Math.min(list.length - 1, (i < 0 ? list.indexOf('medium') : i) + 1)] ?? 'high';
}

/**
 * A route that runs this model. A lane already on that harness and model is reused,
 * so picking "GPT-6.3-Astra" counts as picking the visual lane and the router learns from it.
 */
export function routeForModel(harness: HarnessId, model: string, routes: Route[]): Route {
  const lane = routes.find((r) => r.harness === harness && r.model.toLowerCase() === model.toLowerCase());
  if (lane) return lane;
  const info = allModels().find((m) => m.harness === harness && m.id === model);
  return { id: model, label: info?.label ?? model, harness, model, description: info?.description };
}

/** Resolve a picker value ("codex:gpt-6.1-terra") to a route. */
export function routeForPick(pick: string, routes: Route[]): Route | undefined {
  const m = /^(claude|codex):(.+)$/.exec(pick);
  return m ? routeForModel(m[1] as HarnessId, m[2], routes) : undefined;
}

/**
 * Find a model by a typed tag: the exact id ("gpt-6.1-terra", "haiku"), the id without "gpt-"
 * ("6.1-terra"), or a family name ("terra", "luna"), which means its newest model.
 */
export function findModel(tag: string): ModelInfo | undefined {
  const t = tag.toLowerCase();
  const all = allModels();
  return (
    all.find((m) => m.id.toLowerCase() === t) ??
    all.find((m) => m.id.toLowerCase() === 'gpt-' + t) ??
    all.find((m) => m.id.toLowerCase().endsWith('-' + t))
  );
}
