/**
 * Feature extraction for the learned router. Everything is computed locally and stored
 * only as hashed indices, so the learning log never contains prompt text.
 *
 * Index layout decides each feature's prior (see model.ts):
 *   1..1023        named features with hand-set priors (rule signals, follow-up, length …)
 *   1024..66559    hashed context features (file kinds, git kinds, project)
 *   70000..        hashed words and word pairs
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { Route, RouteDecision, ScoredRoute } from '../router';

export type Vec = [index: number, value: number][];

export interface FeatureSet {
  /** Features of the prompt and project, the same for every lane. */
  common: Record<string, number>;
  /** Features that differ per lane (what the rules said about that lane, …). */
  lanes: Record<string, Record<string, number>>;
}

export const NAMED: Record<string, number> = {
  bias: 1,
  'rule:pick': 2,
  'rule:default': 3,
  'rule:score': 4,
  'ai:pick': 5,
  'prev:same': 6,
  'prev:same&short': 7,
  'len:short': 8,
  'len:med': 9,
  'len:long': 10,
  'is:question': 11,
  'has:code': 12,
};
export const CONTEXT_BASE = 1024;
export const CONTEXT_SIZE = 65536;
export const TOKEN_BASE = 70000;
export const TOKEN_SIZE = 1 << 20;

export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function indexOf(name: string): number {
  if (name in NAMED) return NAMED[name];
  if (name.startsWith('w:') || name.startsWith('b:')) return TOKEN_BASE + (fnv1a(name) % TOKEN_SIZE);
  return CONTEXT_BASE + (fnv1a(name) % CONTEXT_SIZE);
}

const STOP = new Set(
  ('a an the and or but to of in on at for with from into onto by as is are was were be been being it its this that these those ' +
    'i me my we our you your he she they them their can could would should will shall may might must do does did done ' +
    'please just so then also some any all very really quite more most much many few lot lots get got have has had ' +
    'there here what which who whom whose when where why how if else than too not no yes ok okay hey hi let us').split(' '),
);

/** Unigrams (stop words removed) of a prompt; also used for prompt similarity. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_#+.-]+/g) ?? [])
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((w) => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

export function jaccard(a: string[], b: string[]): number {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const KIND: Record<string, string> = {
  css: 'style', scss: 'style', sass: 'style', less: 'style', styl: 'style',
  html: 'markup', svg: 'markup', vue: 'component', svelte: 'component', jsx: 'component', tsx: 'component',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', ico: 'image', figma: 'image',
  ts: 'code', js: 'code', mjs: 'code', cjs: 'code', py: 'code', go: 'code', rs: 'code', java: 'code', rb: 'code',
  c: 'code', h: 'code', cpp: 'code', cs: 'code', php: 'code', kt: 'code', swift: 'code', sh: 'code', sql: 'code',
  json: 'data', yaml: 'data', yml: 'data', toml: 'data', csv: 'data', xml: 'data',
  md: 'doc', mdx: 'doc', txt: 'doc', rst: 'doc',
};
export const kindOf = (file: string) => KIND[(/\.([a-z0-9]+)$/i.exec(file)?.[1] ?? '').toLowerCase()];

const gitCache = new Map<string, { at: number; kinds: string[] }>();

/** Kinds of files changed in the working tree (cached briefly; empty outside git). */
export function gitKinds(cwd: string): string[] {
  const hit = gitCache.get(cwd);
  if (hit && Date.now() - hit.at < 15000) return hit.kinds;
  let kinds: string[] = [];
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd, timeout: 800, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    kinds = [...new Set(out.split('\n').map((l) => kindOf(l.slice(3).trim())).filter(Boolean))] as string[];
  } catch {
    kinds = [];
  }
  gitCache.set(cwd, { at: Date.now(), kinds });
  return kinds;
}

export const projectId = (cwd: string) => createHash('sha1').update(cwd).digest('hex').slice(0, 12);

export interface ExtractInput {
  prompt: string;
  cwd: string;
  routes: Route[];
  scored: ScoredRoute[];
  rules: RouteDecision;
  prevLaneId?: string;
}

export function extract(inp: ExtractInput): FeatureSet {
  const common: Record<string, number> = { bias: 1 };
  const ws = words(inp.prompt);
  const n = ws.length;

  // Words and adjacent word pairs, scaled so a long prompt doesn't outweigh a short one.
  const toks = new Set<string>();
  ws.forEach((w) => toks.add('w:' + w));
  for (let i = 0; i + 1 < ws.length; i++) toks.add(`b:${ws[i]} ${ws[i + 1]}`);
  const tokList = [...toks].slice(0, 48);
  for (const t of tokList) common[t] = 1 / Math.sqrt(tokList.length);

  for (const w of ws) {
    const k = kindOf(w);
    if (k) common['kind:' + k] = 1;
  }
  for (const k of gitKinds(inp.cwd)) common['git:kind:' + k] = 0.5;
  common['proj:' + projectId(inp.cwd)] = 1;
  common[n < 8 ? 'len:short' : n <= 40 ? 'len:med' : 'len:long'] = 1;
  if (/\?\s*$/.test(inp.prompt) || /^\s*(what|why|how|when|where|which|who|is|are|does|do|can)\b/i.test(inp.prompt)) common['is:question'] = 1;
  if (/```|^\s{4}\S/m.test(inp.prompt)) common['has:code'] = 1;

  // What the keyword rules think, per lane. A clear rule pick is a strong prior;
  // a fallback, tie or follow-up is a weak one.
  const sorted = [...inp.scored].sort((a, b) => b.score - a.score);
  const tie = sorted.length > 1 && sorted[0].score > 0 && sorted[0].score === sorted[1].score;
  const lanes: Record<string, Record<string, number>> = {};
  for (const r of inp.routes) {
    const f: Record<string, number> = {};
    const sc = inp.scored.find((x) => x.route.id === r.id)?.score ?? 0;
    if (sc > 0) f['rule:score'] = Math.min(sc, 4) / 4;
    if (inp.rules.route.id === r.id) {
      if (inp.rules.how === 'rules' && !tie) f['rule:pick'] = 1;
      else f['rule:default'] = 1;
    }
    if (inp.prevLaneId === r.id) {
      f['prev:same'] = 1;
      if (n <= 8) f['prev:same&short'] = 1;
    }
    lanes[r.id] = f;
  }
  return { common, lanes };
}

/** One lane's full feature vector, with names kept alongside for explanations. */
export function vectorize(fs: FeatureSet, laneId: string): { vec: Vec; names: string[] } {
  const merged = { ...fs.common, ...(fs.lanes[laneId] ?? {}) };
  const names = Object.keys(merged);
  return { vec: names.map((k) => [indexOf(k), merged[k]] as [number, number]), names };
}

export const commonVec = (fs: FeatureSet): Vec => Object.entries(fs.common).map(([k, v]) => [indexOf(k), v]);
export const laneVec = (fs: FeatureSet, laneId: string): Vec => Object.entries(fs.lanes[laneId] ?? {}).map(([k, v]) => [indexOf(k), v]);

/** Human wording for a feature name, for /why. */
export function explainFeature(name: string): string {
  const fixed: Record<string, string> = {
    'rule:pick': 'keyword rules picked it',
    'rule:default': 'rules fallback',
    'rule:score': 'keyword matches',
    'ai:pick': 'AI picked it',
    'prev:same': 'same lane as last turn',
    'prev:same&short': 'short follow-up',
    'len:short': 'short prompt',
    'len:med': 'medium prompt',
    'len:long': 'long prompt',
    'is:question': 'a question',
    'has:code': 'includes code',
  };
  if (fixed[name]) return fixed[name];
  if (name.startsWith('w:') || name.startsWith('b:')) return `"${name.slice(2)}"`;
  if (name.startsWith('git:kind:')) return `${name.slice(9)} files changed`;
  if (name.startsWith('kind:')) return `mentions ${name.slice(5)} files`;
  if (name.startsWith('proj:')) return 'this project';
  return name;
}
