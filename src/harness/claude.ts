import * as path from 'path';
import { runJsonl } from './process';
import { AgentEvent, RunHandle, RunOptions, truncate, usageText } from './types';

export interface ClaudeConfig {
  bin: string;
  permissionMode: string;
}

function toolTitle(name: string, input: any, cwd: string): string {
  const rel = (p?: string) => (p ? path.relative(cwd, p) || p : '');
  switch (name) {
    case 'Bash':
      return `$ ${input?.command ?? ''}`;
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return `${name} ${rel(input?.file_path ?? input?.notebook_path)}`;
    case 'Glob':
    case 'Grep':
      return `${name} ${input?.pattern ?? ''}`;
    case 'WebFetch':
      return `Fetch ${input?.url ?? ''}`;
    case 'WebSearch':
      return `Search ${input?.query ?? ''}`;
    case 'Task':
    case 'Agent':
      return `Agent: ${input?.description ?? ''}`;
    case 'TodoWrite':
      return 'Update todo list';
    default: {
      const first = input && Object.values(input).find((v) => typeof v === 'string');
      return first ? `${name} ${truncate(String(first), 80)}` : name;
    }
  }
}

function resultText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c?.type === 'text' ? c.text : '')).join('\n');
  return '';
}

export function runClaude(cfg: ClaudeConfig, opts: RunOptions): RunHandle {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', cfg.permissionMode];
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.sessionId) args.push('--resume', opts.sessionId);

  const emit = opts.onEvent;
  const streamedMessages = new Set<string>();
  let currentMsg = '';
  let finalText = '';
  let sawResult = false;

  return runJsonl({
    bin: cfg.bin,
    args,
    cwd: opts.cwd,
    stdin: opts.prompt,
    onJson(ev: any) {
      // Events from inside a subagent carry parent_tool_use_id; the parent's Agent tool row stands for them.
      if (ev.parent_tool_use_id) return;

      if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
        emit({ kind: 'session', sessionId: ev.session_id });
        return;
      }

      if (ev.type === 'stream_event') {
        const e = ev.event;
        if (e?.type === 'message_start') currentMsg = e.message?.id ?? '';
        if (e?.type === 'content_block_delta' && currentMsg) {
          const id = `${currentMsg}:${e.index}`;
          if (e.delta?.type === 'text_delta') {
            streamedMessages.add(currentMsg);
            emit({ kind: 'text', id, text: e.delta.text, append: true });
          } else if (e.delta?.type === 'thinking_delta') {
            emit({ kind: 'thinking', id, text: e.delta.thinking, append: true });
          }
        }
        return;
      }

      if (ev.type === 'assistant') {
        const msg = ev.message;
        (msg?.content ?? []).forEach((block: any, i: number) => {
          if (block.type === 'tool_use') {
            emit({ kind: 'tool', id: block.id, title: toolTitle(block.name, block.input, opts.cwd), status: 'running' });
          } else if (block.type === 'text' && !streamedMessages.has(msg.id)) {
            // No partial stream arrived for this message (older CLI): show it whole.
            emit({ kind: 'text', id: `${msg.id}:full:${i}`, text: block.text });
          }
        });
        return;
      }

      if (ev.type === 'user') {
        for (const block of ev.message?.content ?? []) {
          if (block.type === 'tool_result') {
            emit({
              kind: 'tool',
              id: block.tool_use_id,
              title: '',
              status: block.is_error ? 'error' : 'done',
              output: truncate(resultText(block.content), 4000),
            });
          }
        }
        return;
      }

      if (ev.type === 'result') {
        sawResult = true;
        finalText = typeof ev.result === 'string' ? ev.result : '';
        if (ev.is_error || ev.subtype !== 'success') {
          emit({ kind: 'error', text: finalText || `Claude Code stopped: ${ev.subtype}` });
        }
        const u = ev.usage;
        const cached = u?.cache_read_input_tokens ?? 0;
        const usage = u ? usageText({ input: (u.input_tokens ?? 0) + cached + (u.cache_creation_input_tokens ?? 0), cached, output: u.output_tokens ?? 0 }) : undefined;
        emit({ kind: 'done', finalText, usage });
      }
    },
    onExit(code, stderr, cancelled) {
      if (sawResult) return;
      if (cancelled) emit({ kind: 'error', text: 'Stopped.' });
      else emit({ kind: 'error', text: `claude exited with code ${code}.\n${truncate(stderr, 2000)}` });
      emit({ kind: 'done', finalText });
    },
  });
}

/** One-shot, tool-less call used by the AI router. */
export function askClaude(bin: string, model: string, prompt: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const handle = runJsonl({
      bin,
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--tools', '', '--no-session-persistence'],
      cwd,
      stdin: prompt,
      onJson(ev: any) {
        if (ev.type === 'result' && typeof ev.result === 'string') {
          text = ev.result;
          // The answer is in. The CLI takes another half second to exit; don't wait for that.
          if (text) {
            clearTimeout(timer);
            resolve(text);
          }
        }
      },
      onExit(code, stderr) {
        clearTimeout(timer);
        if (text) resolve(text);
        else reject(new Error(stderr || `claude exited with code ${code}`));
      },
    });
    const timer = setTimeout(() => {
      handle.cancel();
      reject(new Error('router timed out'));
    }, timeoutMs);
  });
}
