/**
 * Benchmark data from Artificial Analysis (https://artificialanalysis.ai/), free API tier.
 * Attribution is required wherever this data is shown.
 *
 * The key lives in ~/.config/highwai/credentials.json (mode 600) or ARTIFICIAL_ANALYSIS_API_KEY.
 * Data is cached in the shared state dir, so the CLI and the VS Code panel use one copy,
 * refreshed at most once a day. Without a key, routing uses built-in estimates.
 *
 * Artificial Analysis sometimes stops publishing a score. The last one is then kept, moved to the
 * current scale, so a model doesn't fall back to a guess (see keepLastScores).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const AA_ATTRIBUTION = 'Benchmarks: Artificial Analysis (artificialanalysis.ai)';
const API = process.env.HIGHWAI_AA_URL || 'https://artificialanalysis.ai/api/v2/language/models/free';
const MAX_AGE_MS = 24 * 3600 * 1000;

export interface AAModel {
  id: string;
  name: string;
  slug: string;
  creator: string;
  release?: string;
  intelligence: number | null;
  coding: number | null;
  agentic: number | null;
  /** Output tokens per second. */
  tps: number | null;
  /** Seconds to the first answer token (after any thinking). */
  ttfat: number | null;
  /** US dollars per task to run the Intelligence Index: a proxy for how much of a plan a variant uses. */
  cost?: number | null;
  /** Scores no longer published, and when each last was (ms). Their values are on the current scale. */
  kept?: Partial<Record<ScoreField, number>>;
}

const SCORE_FIELDS = ['intelligence', 'coding', 'agentic', 'cost'] as const;
type ScoreField = (typeof SCORE_FIELDS)[number];

export interface AACache {
  fetchedAt: number;
  indexVersion?: number;
  models: AAModel[];
}

const configDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'highwai');
export const credentialsPath = () => path.join(configDir(), 'credentials.json');
const cachePath = (stateDir: string) => path.join(stateDir, 'aa-benchmarks.json');
/** Written by versions that didn't keep scores. Read only until the first refresh, never written. */
const oldCachePath = (stateDir: string) => path.join(stateDir, 'aa-models.json');

export function aaKey(): string | undefined {
  const env = process.env.ARTIFICIAL_ANALYSIS_API_KEY?.trim();
  if (env) return env;
  try {
    const k = JSON.parse(fs.readFileSync(credentialsPath(), 'utf8'))?.artificialAnalysisKey;
    return typeof k === 'string' && k.trim() ? k.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Save (or with an empty key, remove) the key. Only the owner can read the file. */
export function saveAaKey(key: string) {
  fs.mkdirSync(configDir(), { recursive: true });
  let creds: Record<string, unknown> = {};
  try {
    creds = JSON.parse(fs.readFileSync(credentialsPath(), 'utf8'));
  } catch {
    /* new file */
  }
  if (key.trim()) creds.artificialAnalysisKey = key.trim();
  else delete creds.artificialAnalysisKey;
  fs.writeFileSync(credentialsPath(), JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(credentialsPath(), 0o600);
}

let memo: { path: string; mtime: number; data: AACache } | undefined;

export function loadAaCache(stateDir: string): AACache | undefined {
  return readCache(cachePath(stateDir)) ?? readCache(oldCachePath(stateDir));
}

function readCache(p: string): AACache | undefined {
  try {
    const mtime = fs.statSync(p).mtimeMs;
    if (memo && memo.path === p && memo.mtime === mtime) return memo.data;
    const data = JSON.parse(fs.readFileSync(p, 'utf8')) as AACache;
    if (!Array.isArray(data?.models)) return undefined;
    memo = { path: p, mtime, data };
    return data;
  } catch {
    return undefined;
  }
}

const num = (v: unknown): number | null => (typeof v === 'number' && isFinite(v) ? v : null);

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * Fill scores missing from `fresh` with the last published ones in `prev`.
 * The index gets re-based now and then, so an old number can't be compared with new ones as it is:
 * it moves by the typical change of the models nearest to it that have a score in both.
 */
export function keepLastScores(prev: AACache | undefined, fresh: AACache): AACache {
  if (!prev) return fresh;
  const byId = new Map(fresh.models.map((m) => [m.id, m]));
  const bySlug = new Map(fresh.models.map((m) => [m.slug, m]));
  const pairs = prev.models.map((old) => ({ old, now: byId.get(old.id) ?? bySlug.get(old.slug) }));
  const filled = new Map<AAModel, AAModel>();
  for (const f of SCORE_FIELDS) {
    const both = pairs.flatMap(({ old, now }) => (now && old[f]! > 0 && now[f]! > 0 && !old.kept?.[f] ? [{ was: old[f]!, ratio: now[f]! / old[f]! }] : []));
    const moved = (v: number) => {
      const near = both.map((b) => ({ ...b, d: Math.abs(Math.log(b.was / v)) })).sort((a, b) => a.d - b.d).slice(0, 9);
      return near.length < 5 ? v : v * median(near.map((b) => b.ratio));
    };
    for (const { old, now } of pairs) {
      if (!(old[f]! > 0) || now?.[f] != null) continue;
      // A model gone from the list altogether keeps its entry.
      const key = now ?? old;
      const m = filled.get(key) ?? { ...key };
      m[f] = moved(old[f]!);
      m.kept = { ...m.kept, [f]: old.kept?.[f] ?? prev.fetchedAt };
      filled.set(key, m);
    }
  }
  const names = new Set(fresh.models.map((m) => m.name));
  const gone = pairs.filter((p) => !p.now && filled.has(p.old) && !names.has(p.old.name)).map((p) => filled.get(p.old)!);
  return { ...fresh, models: [...fresh.models.map((m) => filled.get(m) ?? m), ...gone] };
}

/** Fetch every page of the free model list and cache the fields routing uses. */
export async function refreshAa(stateDir: string, key = aaKey(), timeoutMs = 20000): Promise<AACache> {
  if (!key) throw new Error('No Artificial Analysis API key. Run `highwai aa-key` or set ARTIFICIAL_ANALYSIS_API_KEY.');
  const models: AAModel[] = [];
  let indexVersion: number | undefined;
  for (let page = 1; page <= 20; page++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${API}?page=${page}`, { headers: { 'x-api-key': key, accept: 'application/json' }, signal: ctl.signal });
    } catch (e: any) {
      throw new Error(`Could not reach Artificial Analysis: ${e?.name === 'AbortError' ? 'timed out' : e?.message ?? e}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) throw new Error('Artificial Analysis rejected the API key (401). Check it with `highwai aa-key`.');
    if (res.status === 429) throw new Error('Artificial Analysis rate limit reached (429). Using the cached data for now.');
    if (!res.ok) throw new Error(`Artificial Analysis returned ${res.status}.`);
    const body: any = await res.json();
    indexVersion ??= num(body?.intelligence_index_version) ?? undefined;
    for (const m of Array.isArray(body?.data) ? body.data : []) {
      const ev = m?.evaluations ?? {};
      const perf = m?.performance_v3 ?? {};
      models.push({
        id: String(m.id ?? ''),
        name: String(m.name ?? ''),
        slug: String(m.slug ?? ''),
        creator: String(m.model_creator?.name ?? ''),
        release: m.release_date ?? undefined,
        intelligence: num(ev.artificial_analysis_intelligence_index),
        coding: num(ev.artificial_analysis_coding_index),
        agentic: num(ev.artificial_analysis_agentic_index),
        tps: num(perf.mean_output_tokens_per_second),
        ttfat: num(perf.mean_time_to_first_answer_token_seconds) ?? num(perf.mean_time_to_first_token_seconds),
        cost: num(m?.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost),
      });
    }
    if (!body?.pagination?.has_more) break;
  }
  if (!models.length) throw new Error('Artificial Analysis returned no models.');
  const data = keepLastScores(loadAaCache(stateDir), { fetchedAt: Date.now(), indexVersion, models });
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = `${cachePath(stateDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, cachePath(stateDir));
  return data;
}

let lastAttempt = 0;

/** Refresh in the background when the cache is missing or a day old. Never throws. */
export function maybeRefreshAa(stateDir: string, onDone?: (err?: Error) => void) {
  const key = aaKey();
  if (!key) return;
  const cache = loadAaCache(stateDir);
  // Caches written before costs were kept are refreshed at once.
  if (cache && Date.now() - cache.fetchedAt < MAX_AGE_MS && cache.models.some((m) => 'cost' in m)) return;
  if (Date.now() - lastAttempt < 10 * 60 * 1000) return;
  lastAttempt = Date.now();
  refreshAa(stateDir, key).then(
    () => onDone?.(),
    (e) => onDone?.(e instanceof Error ? e : new Error(String(e))),
  );
}

export const ageText = (ms: number) => {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};
