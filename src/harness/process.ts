import { spawn, execFileSync } from 'child_process';
import { RunHandle } from './types';

let loginPath: string | undefined;

/** The agents run shell commands (npm, git, …) so give them your login-shell PATH. */
function childEnv(): NodeJS.ProcessEnv {
  if (loginPath === undefined && process.platform !== 'win32') {
    try {
      const shell = process.env.SHELL || '/bin/zsh';
      loginPath = execFileSync(shell, ['-lc', 'printf %s "$PATH"'], { timeout: 4000, encoding: 'utf8' });
    } catch {
      loginPath = '';
    }
  }
  const env = { ...process.env };
  if (loginPath) env.PATH = Array.from(new Set([...loginPath.split(':'), ...(env.PATH ?? '').split(':')])).filter(Boolean).join(':');
  // Set when VS Code itself was started from inside a Claude Code shell; it would confuse the child.
  delete env.CLAUDECODE;
  return env;
}

export interface JsonlProcess {
  bin: string;
  args: string[];
  cwd: string;
  stdin: string;
  onJson: (obj: any) => void;
  /** Called once at exit with the exit code and the tail of stderr. */
  onExit: (code: number | null, stderr: string, cancelled: boolean) => void;
}

/** Spawn a CLI, feed the prompt on stdin, and parse JSON Lines from stdout. */
export function runJsonl(p: JsonlProcess): RunHandle {
  const child = spawn(p.bin, p.args, { cwd: p.cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  let cancelled = false;
  let buf = '';
  let stderr = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        p.onJson(JSON.parse(line));
      } catch {
        // Non-JSON noise on stdout: ignore.
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => {
    stderr = (stderr + c).slice(-8000);
  });

  // Codex waits for more stdin unless it is closed, so always end it.
  child.stdin.on('error', () => {});
  child.stdin.end(p.stdin);

  const done = new Promise<void>((resolve) => {
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
    });
    child.on('close', (code) => {
      if (buf.trim()) {
        try {
          p.onJson(JSON.parse(buf.trim()));
        } catch {
          /* ignore */
        }
      }
      p.onExit(code, stderr.trim(), cancelled);
      resolve();
    });
  });

  return {
    done,
    cancel() {
      if (child.exitCode !== null) return;
      cancelled = true;
      child.kill('SIGINT');
      setTimeout(() => child.exitCode === null && child.kill('SIGTERM'), 2500);
      setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 6000);
    },
  };
}
