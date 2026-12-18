import * as path from 'path';
import { runJsonl } from './process';
import { RunHandle, RunOptions, Tokens, truncate, usageText } from './types';

export interface CodexConfig {
  bin: string;
  sandbox: string;
}

let runCounter = 0;

function commandTitle(cmd: string): string {
  // Codex wraps commands as `/bin/zsh -lc <cmd>`; show just the command.
  const m = /^\S*\/(?:ba|z)?sh\s+-l?c\s+([\s\S]*)$/.exec(cmd);
  let inner = m ? m[1] : cmd;
  if (/^(['"]).*\1$/s.test(inner)) inner = inner.slice(1, -1);
  return `$ ${inner}`;
}

export function runCodex(cfg: CodexConfig, opts: RunOptions): RunHandle {
  const common = ['--json', '--skip-git-repo-check', '-c', `sandbox_mode="${cfg.sandbox}"`, '-c', 'approval_policy="never"'];
  if (opts.model) common.push('-m', opts.model);
  if (opts.effort) common.push('-c', `model_reasoning_effort="${opts.effort}"`);
  // `-` reads the prompt from stdin.
  const args = opts.sessionId ? ['exec', 'resume', ...common, opts.sessionId, '-'] : ['exec', ...common, '-'];

  const emit = opts.onEvent;
  const run = `codex${++runCounter}`;
  const id = (itemId: string) => `${run}:${itemId}`;
  let finalText = '';
  let finished = false;
  let lastError = '';

  const onItem = (item: any, phase: 'started' | 'updated' | 'completed') => {
    switch (item?.type) {
      case 'agent_message':
        if (item.text) {
          finalText = item.text;
          emit({ kind: 'text', id: id(item.id), text: item.text });
        }
        break;
      case 'reasoning':
        if (item.text) emit({ kind: 'thinking', id: id(item.id), text: item.text });
        break;
      case 'command_execution': {
        const failed = phase === 'completed' && (item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0));
        emit({
          kind: 'tool',
          id: id(item.id),
          title: commandTitle(item.command ?? ''),
          status: phase !== 'completed' ? 'running' : failed ? 'error' : 'done',
          output: item.aggregated_output ? truncate(item.aggregated_output, 4000) : undefined,
        });
        break;
      }
      case 'file_change': {
        const files = (item.changes ?? []).map((c: any) => `${c.kind ?? 'edit'} ${path.relative(opts.cwd, c.path) || c.path}`);
        emit({
          kind: 'tool',
          id: id(item.id),
          title: `Edit ${files.length === 1 ? files[0].replace(/^\w+ /, '') : `${files.length} files`}`,
          status: phase !== 'completed' ? 'running' : item.status === 'failed' ? 'error' : 'done',
          output: files.join('\n'),
        });
        break;
      }
      case 'mcp_tool_call':
        emit({
          kind: 'tool',
          id: id(item.id),
          title: `${item.server ?? 'mcp'}.${item.tool ?? ''}`,
          status: phase !== 'completed' ? 'running' : item.status === 'failed' ? 'error' : 'done',
          output: item.error?.message,
        });
        break;
      case 'web_search':
        emit({ kind: 'tool', id: id(item.id), title: `Search ${item.query ?? ''}`, status: phase === 'completed' ? 'done' : 'running' });
        break;
      case 'todo_list':
        emit({
          kind: 'tool',
          id: id(item.id),
          title: 'Plan',
          status: 'done',
          output: (item.items ?? []).map((t: any) => `${t.completed ? '☑' : '☐'} ${t.text}`).join('\n'),
        });
        break;
      case 'error':
        // Error *items* are warnings: the turn goes on, and `turn.failed` reports real failures.
        // Switching models mid-chat is what highwAI does, so that warning says nothing new.
        if (phase === 'completed' && item.message && !/^This session was recorded with model /.test(item.message)) emit({ kind: 'notice', text: item.message });
        break;
    }
  };

  return runJsonl({
    bin: cfg.bin,
    args,
    cwd: opts.cwd,
    stdin: opts.prompt,
    onJson(ev: any) {
      switch (ev.type) {
        case 'thread.started':
          if (ev.thread_id) emit({ kind: 'session', sessionId: ev.thread_id });
          break;
        case 'item.started':
          onItem(ev.item, 'started');
          break;
        case 'item.updated':
          onItem(ev.item, 'updated');
          break;
        case 'item.completed':
          onItem(ev.item, 'completed');
          break;
        case 'turn.completed': {
          finished = true;
          const u = ev.usage;
          // Codex reports the whole session's total, so take off what was there before this turn.
          const total: Tokens | undefined = u ? { input: u.input_tokens ?? 0, cached: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 } : undefined;
          const was = opts.sessionId ? opts.totalBefore : { input: 0, cached: 0, output: 0 };
          const mine = total && was && total.input >= was.input ? { input: total.input - was.input, cached: total.cached - was.cached, output: total.output - was.output } : undefined;
          emit({ kind: 'done', finalText, usage: mine && usageText(mine), total });
          break;
        }
        case 'turn.failed':
          finished = true;
          emit({ kind: 'error', text: ev.error?.message || lastError || 'Codex turn failed' });
          emit({ kind: 'done', finalText });
          break;
        case 'error':
          // Also sent for a dropped connection it recovers from; only a failed turn is a failure.
          lastError = ev.message ?? 'Codex error';
          if (/^reconnecting/i.test(lastError)) emit({ kind: 'notice', text: lastError });
          break;
      }
    },
    onExit(code, stderr, cancelled) {
      if (finished) return;
      if (cancelled) emit({ kind: 'error', text: 'Stopped.' });
      else emit({ kind: 'error', text: `${lastError || `codex exited with code ${code}.`}\n${truncate(stderr, 2000)}`.trim() });
      emit({ kind: 'done', finalText });
    },
  });
}
