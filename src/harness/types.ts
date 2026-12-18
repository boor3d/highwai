export type HarnessId = 'claude' | 'codex';

/** Harness-neutral events the chat panel renders. */
export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  /** Assistant prose. `append` adds to the block with this id; otherwise it replaces it. */
  | { kind: 'text'; id: string; text: string; append?: boolean }
  | { kind: 'thinking'; id: string; text: string; append?: boolean }
  | { kind: 'tool'; id: string; title: string; status: 'running' | 'done' | 'error'; output?: string }
  | { kind: 'error'; text: string }
  /** Something the router did mid-turn, like moving to another model. */
  | { kind: 'notice'; text: string }
  /** `total` is the harness session's running total, where the harness reports one (Codex). */
  | { kind: 'done'; finalText: string; usage?: string; total?: Tokens };

export interface Tokens {
  /** All input, cached or not. */
  input: number;
  cached: number;
  output: number;
}

/** "2717 new · 26116 cached · 98 out": cached input is cheaper and faster, so it is shown apart. */
export const usageText = (t: Tokens) => `${Math.max(0, t.input - t.cached)} new · ${t.cached} cached · ${t.output} out`;

export interface RunOptions {
  prompt: string;
  model: string;
  effort?: string;
  cwd: string;
  /** Resume this harness session, if we have one. */
  sessionId?: string;
  /** That session's token total so far, if known, so this turn's share can be worked out. */
  totalBefore?: Tokens;
  onEvent: (e: AgentEvent) => void;
}

export interface RunHandle {
  /** Resolves when the process exits. */
  done: Promise<void>;
  cancel(): void;
}

export const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s);
