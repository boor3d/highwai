/**
 * Reads what a prompt needs, on a fixed rubric, so models can be matched to it.
 *
 * The AI reading asks a small model (Claude Haiku by default, through the user's own Claude
 * Code login) to score the request 0–3 on each need. It starts while the user is still typing,
 * so it is usually ready on Enter. The keyword reading is instant and is the fallback.
 */
import { createHash } from 'crypto';
import { askClaude } from './harness/claude';

/** What the prompt needs from a model, then how open-ended it is and what a mistake would cost. */
export const NEEDS = ['coding', 'agentic', 'visual', 'reasoning', 'speed', 'vague', 'risk'] as const;
export type Need = (typeof NEEDS)[number];
export type Needs = Record<Need, number>;

export interface Reading {
  needs: Needs;
  source: 'ai' | 'keywords';
  /** A few words on what the task is (AI reading only). */
  task?: string;
  /** Keyword hits behind a keyword reading. 0 means it is a guess. */
  hits: number;
}

export const NEED_LABEL: Record<Need, string> = {
  coding: 'coding',
  agentic: 'multi-step',
  visual: 'visual',
  reasoning: 'hard reasoning',
  speed: 'speed',
  vague: 'open-ended',
  risk: 'stakes',
};

// ---------------------------------------------------------------- keyword reading

const LEX: Record<Exclude<Need, 'speed'> | 'quick', string[]> = {
  vague: ['better', 'nicer', 'improve', 'clean up', 'polish', 'feels off', 'feels wrong', 'something is', 'somehow', 'pop', 'modern', 'easier to use'],
  risk: [
    'production', 'prod', 'live site', 'customers', 'payment', 'billing', 'checkout', 'charge', 'refund', 'invoice', 'password', 'secret',
    'api key', 'credential', 'security', 'drop table', 'drop the', 'truncate', 'delete all', 'wipe', 'force push', 'push force', 'irreversible', 'outage',
  ],
  coding: [
    'code', 'implement', 'refactor', 'bug', 'fix', 'debug', 'error', 'exception', 'stack trace', 'traceback', 'test', 'unit test',
    'function', 'class', 'method', 'api', 'endpoint', 'backend', 'database', 'sql', 'query', 'schema', 'migration', 'compile',
    'build error', 'typescript', 'javascript', 'python', 'rust', 'go', 'java', 'type error', 'lint', 'algorithm', 'script', 'cli',
    'regex', 'parse', 'async', 'crash', 'component', 'hook', 'module', 'package', 'dependency', '.ts', '.tsx', '.js', '.py', '.go', '.rs', '.java', '.sql',
  ],
  agentic: [
    'across the codebase', 'across the repo', 'whole repo', 'entire project', 'end to end', 'e2e', 'set up', 'setup', 'scaffold',
    'migrate', 'migration', 'build an app', 'build a', 'from scratch', 'deploy', 'pipeline', 'integrate', 'all the files', 'every file',
    'multiple files', 'install', 'configure', 'automate', 'run the tests', 'ci', 'docker', 'upgrade', 'port', 'rewrite',
  ],
  visual: [
    'ui', 'ux', 'design', 'redesign', 'css', 'scss', 'tailwind', 'style', 'styling', 'layout', 'visual', 'look', 'looks', 'pretty',
    'beautiful', 'color', 'colour', 'palette', 'font', 'typography', 'animation', 'animate', 'transition', 'screenshot', 'image',
    'picture', 'mockup', 'wireframe', 'figma', 'responsive', 'dark mode', 'theme', 'icon', 'logo', 'svg', 'chart', 'graph', 'dashboard',
    'frontend', 'front-end', 'spacing', 'padding', 'margin', 'align', 'pixel', 'landing page', 'hero', 'button', 'modal', 'navbar',
    'sidebar', '3d', '3d model', '3d asset', 'asset', 'mesh', 'texture', 'shader', 'render', 'rendering', 'blender', 'three.js',
    'threejs', 'webgl', 'webgpu', 'gltf', 'glb', 'fbx', 'usdz', 'sprite', 'illustration', 'sculpt', 'low poly', 'material', 'lighting',
    'scene', 'game art', 'concept art', 'voxel', 'particle', 'vfx', 'canvas', 'video', '.css', '.scss', '.svg', '.png', '.jpg', '.glb', '.gltf', '.fbx', '.obj', '.blend',
  ],
  reasoning: [
    'architecture', 'architect', 'design a system', 'system design', 'tradeoff', 'trade-off', 'prove', 'algorithm', 'optimize',
    'optimise', 'complex', 'tricky', 'race condition', 'concurrency', 'deadlock', 'memory leak', 'security', 'vulnerability',
    'root cause', 'why does', 'performance', 'math', 'plan', 'strategy', 'analyze', 'analyse', 'research', 'compare', 'evaluate',
    'investigate', 'figure out', 'hard', 'subtle', 'intermittent', 'flaky',
  ],
  quick: [
    'what is', "what's", 'what does', 'explain', 'how do i', 'difference between', 'summarize', 'summary', 'meaning of', 'tl;dr',
    'quick', 'quickly', 'briefly', 'one line', 'remind me', 'just', 'rename', 'typo',
  ],
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const regexes = new Map<string, RegExp>();
function countHits(text: string, list: string[]): number {
  let n = 0;
  for (const kw of list) {
    let re = regexes.get(kw);
    if (!re) {
      const plural = /[a-z]$/.test(kw) ? '(?:e?s)?' : '';
      const before = /^\w/.test(kw) ? '(?<![\\w])' : '';
      re = new RegExp(`${before}${escapeRe(kw)}${plural}(?![\\w])`, 'i');
      regexes.set(kw, re);
    }
    if (re.test(text)) n += kw.includes(' ') ? 2 : 1;
  }
  return n;
}

const sat = (hits: number) => 1 - Math.exp(-0.6 * hits);
const clamp = (x: number) => Math.max(0, Math.min(1, x));

export function keywordReading(prompt: string): Reading {
  const text = prompt.toLowerCase();
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const h = {
    coding: countHits(text, LEX.coding),
    agentic: countHits(text, LEX.agentic),
    visual: countHits(text, LEX.visual),
    reasoning: countHits(text, LEX.reasoning),
    quick: countHits(text, LEX.quick),
    risk: countHits(text, LEX.risk),
  };
  const hasCode = /```|\b[\w-]+\.(ts|tsx|js|py|go|rs|java|rb|cs|cpp|c|h|swift|kt|sql)\b/.test(prompt);
  const needs: Needs = {
    coding: clamp(0.2 + 0.8 * sat(h.coding) + (hasCode ? 0.25 : 0)),
    agentic: clamp(0.15 + 0.85 * sat(h.agentic) + (wordCount > 60 ? 0.15 : 0)),
    visual: clamp(sat(h.visual)),
    reasoning: clamp(0.3 + 0.7 * sat(h.reasoning) + (wordCount > 60 ? 0.15 : 0) - (h.quick ? 0.15 : 0)),
    speed: clamp(0.2 + 0.6 * sat(h.quick) + (wordCount <= 8 && /\?\s*$/.test(prompt) ? 0.2 : 0)),
    vague: clamp(sat(countHits(text, LEX.vague))),
    risk: clamp(0.15 + 0.85 * sat(h.risk)),
  };
  // Visual work in a repo is still code.
  if (needs.visual >= 0.45) needs.coding = Math.max(needs.coding, 0.35);
  return { needs, source: 'keywords', hits: h.coding + h.agentic + h.visual + h.reasoning + h.quick + h.risk };
}

// ---------------------------------------------------------------- trivial prompts

const GREETING = /^(hi|hello|hey|yo|thanks|thank you|thx|ok|okay|test|testing|ping)( (there|again|test))?[\s!.]*$/i;
const BARE = /^(ls|ll|pwd|whoami|uptime|date|df|du|tree)$/;
const WITH_FILE = /^(cat|head|tail|wc|stat|file)$/;
const SUB: Record<string, RegExp> = {
  git: /^(status|log|diff|branch|show|remote|stash)$/,
  npm: /^(ls|outdated|-v|--version)$/,
  node: /^(-v|--version)$/,
  python3: /^(-V|--version)$/,
};
/** A flag, a number, a path, a file name or HEAD: not a word of prose. */
const ARG = /^(-{1,2}[\w-]+(=\S+)?|\d+|[~.]|\S*\/\S*|[\w-]*\.\w+|HEAD\S*)$/;

/**
 * A bare shell command that only looks ("ls", "git status", "cat package.json"), or a greeting.
 * Any model can do these, so they skip the AI reading. Deliberately strict: "find the bug",
 * "git diff looks wrong" and "cat pictures" are not commands.
 */
export function trivialReading(prompt: string): Reading | undefined {
  const text = prompt.trim();
  if (!text || text.length > 80 || text.includes('\n')) return undefined;
  const greeting = GREETING.test(text);
  if (!greeting) {
    const [cmd, ...args] = text.split(/\s+/);
    const sub = Object.prototype.hasOwnProperty.call(SUB, cmd) && SUB[cmd].test(args[0] ?? '');
    const rest = sub ? args.slice(1) : BARE.test(cmd) || (WITH_FILE.test(cmd) && args.length) ? args : undefined;
    if (!rest || !rest.every((a) => ARG.test(a))) return undefined;
  }
  return { needs: { coding: 0, agentic: 0, visual: 0, reasoning: 0, speed: 1, vague: 0, risk: 0 }, source: 'keywords', task: greeting ? 'a greeting' : 'a simple command', hits: 0 };
}

/** The promise's value if it is ready in time, else undefined. The work itself carries on. */
export const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]).finally(() => clearTimeout(timer));
};

// ---------------------------------------------------------------- AI reading

/**
 * Every level has a plain test and examples, so the same prompt gets the same score twice.
 * test/rubric-prompts.csv holds prompts with the scores they should get; don't reuse them here.
 */
const RUBRIC = `You score a request sent to an AI coding agent, so the right model can be picked for it.
Score the request on seven scales, 0 to 3. Judge the work it would really take, not how it is worded. Score each scale on its own, by the closest example.

coding: how much the result depends on writing code well
 0 no code at all ("suggest a team name", "which database suits us")
 1 talking about code (explaining, designing), or a one-line or config edit ("what does this hook do", "bump the version")
 2 one contained piece: a function, a query, a regex, a script, a rename ("add a field to the form")
 3 a whole feature, a refactor, or tracking down a real bug, however small the fix ("add user search", "orders vanish after a refresh")
agentic: how many steps with files and commands
 0 answer in chat, nothing to open or run: questions, advice, designs, a snippet ("write a date parser")
 1 look at or change one place, reading a few files counts ("fix this label", "explain our cache module", "test this function")
 2 edit several files, or find a cause and then check the fix ("add user search", "why do uploads fail, fix it")
 3 a whole project or a long run ("migrate the repo to pnpm", "build and ship an app")
visual: how much the look decides success
 0 nothing to see
 1 a small visible element, look hardly matters ("add a tooltip")
 2 layout or styling matters as well as behavior ("the sidebar breaks on small screens", "add a themes menu")
 3 the look is the point ("restyle the homepage", "model a 3d chair", "draw a logo")
reasoning: how hard the thinking is
 0 recall or mechanical, even across many files ("what port does ssh use", "rename a file")
 1 one clear way to do it ("add pagination", "write a csv parser")
 2 must diagnose or weigh options ("queue or cron job for this?", "requests got slow last week")
 3 subtle or deep: intermittent bugs, concurrency, system design, security analysis, hard algorithms
speed: how much a fast answer beats a deep one
 0 long or hard work where quality is everything (migrations, system design, intermittent bugs)
 1 normal work ("add pagination", "write tests for this module")
 2 a small job someone waits for ("write a one-line script", "explain this file")
 3 a quick question or tiny edit ("what does -p do", "fix this label")
vague: how much the agent must decide for itself what is wanted
 0 the request says what to do; a good engineer would just start, even if small details are missing ("rename x to y", "bump the version to 2.1")
 1 clear goal, but real choices left open ("add a themes menu", "orders vanish after a refresh")
 2 the goal is clear but its shape is open ("design a permissions system", "make onboarding simpler")
 3 no concrete target ("make it nicer", "improve this code")
risk: what a mistake would cost
 0 nothing changes, or harmless ("what is a closure", "fix this label", "draw a logo")
 1 ordinary code changes, easy to undo in git
 2 reaches users or is costly to get wrong: live outages, public APIs, big upgrades, sign-in, security review
 3 money, secrets, or can't be undone: deleting data, payment bugs, credentials, anything that cannot be restored`;

export function rubricPrompt(prompt: string, previous?: string): string {
  return [
    RUBRIC,
    '',
    'Reply with only JSON, no prose: {"coding":n,"agentic":n,"visual":n,"reasoning":n,"speed":n,"vague":n,"risk":n,"task":"5 to 8 words on what the task is"}',
    previous ? `\nThe previous request in this chat, for context only:\n<<<\n${previous.slice(0, 600)}\n>>>` : '',
    `\nThe request to score:\n<<<\n${prompt.slice(0, 4000)}\n>>>`,
  ].join('\n');
}

export function parseRubric(reply: string): { needs: Needs; task?: string } | undefined {
  const m = /\{[\s\S]*\}/.exec(reply);
  if (!m) return undefined;
  try {
    const o = JSON.parse(m[0]);
    const needs = {} as Needs;
    for (const k of NEEDS) {
      const v = Number(o[k] ?? (k === 'vague' || k === 'risk' ? 0 : NaN));
      if (!isFinite(v)) return undefined;
      needs[k] = clamp(v / 3);
    }
    return { needs, task: typeof o.task === 'string' ? o.task.slice(0, 80) : undefined };
  } catch {
    return undefined;
  }
}

interface Entry {
  at: number;
  promise: Promise<Reading | undefined>;
  value?: Reading;
}

/** AI readings, cached by prompt, shared by the live preview and the decision on Enter. */
export class RubricReader {
  private cache = new Map<string, Entry>();
  private inflight = 0;

  constructor(private bin: () => string, private model: () => string) {}

  private key(prompt: string, previous?: string) {
    return createHash('sha1').update(prompt.trim().replace(/\s+/g, ' ').toLowerCase()).update('\0').update(previous ?? '').digest('hex');
  }

  /** A finished AI reading for this prompt, if there is one. */
  cached(prompt: string, previous?: string): Reading | undefined {
    return this.cache.get(this.key(prompt, previous))?.value;
  }

  pending(prompt: string, previous?: string): boolean {
    const e = this.cache.get(this.key(prompt, previous));
    return !!e && !e.value;
  }

  /** Start (or join) the AI reading. Resolves undefined if it fails. */
  read(prompt: string, cwd: string, previous?: string, timeoutMs = 20000): Promise<Reading | undefined> {
    const key = this.key(prompt, previous);
    const hit = this.cache.get(key);
    if (hit) return hit.promise;
    const entry: Entry = { at: Date.now(), promise: Promise.resolve(undefined) };
    this.inflight++;
    entry.promise = (async () => {
      try {
        const reply = await askClaude(this.bin(), this.model(), rubricPrompt(prompt, previous), cwd, timeoutMs);
        const parsed = parseRubric(reply);
        if (!parsed) return undefined;
        const r: Reading = { needs: parsed.needs, task: parsed.task, source: 'ai', hits: 0 };
        entry.value = r;
        return r;
      } catch {
        return undefined;
      } finally {
        this.inflight--;
        if (!entry.value) this.cache.delete(key); // let a failed reading be retried
      }
    })();
    this.cache.set(key, entry);
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value!);
    return entry.promise;
  }

  /** While typing: start a reading only if none is running, so a burst of edits costs one call. */
  prefetch(prompt: string, cwd: string, previous?: string): Promise<Reading | undefined> | undefined {
    if (this.inflight > 0 || this.cache.has(this.key(prompt, previous))) return undefined;
    return this.read(prompt, cwd, previous);
  }
}
