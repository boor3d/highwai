import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { HarnessId } from './types';

const home = os.homedir();
const isExe = (p: string) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** VS Code started from the Dock does not get your shell PATH, so ask a login shell. */
function fromLoginShell(bin: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-lc', `command -v ${bin}`], { timeout: 4000, encoding: 'utf8' }).trim();
    return out && isExe(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function fromPath(bin: string): string | undefined {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      if (isExe(p)) return p;
    }
  }
  return undefined;
}

/** Codex ships inside the ChatGPT VS Code extension; use the newest copy installed. */
function codexFromExtensions(): string | undefined {
  const roots = [path.join(home, '.vscode', 'extensions'), path.join(home, '.cursor', 'extensions')];
  const found: { p: string; mtime: number }[] = [];
  for (const root of roots) {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(root).filter((d) => d.startsWith('openai.chatgpt-'));
    } catch {
      continue;
    }
    for (const d of dirs) {
      const bin = path.join(root, d, 'bin');
      let plats: string[] = [];
      try {
        plats = fs.readdirSync(bin);
      } catch {
        continue;
      }
      for (const plat of plats) {
        for (const name of ['codex', 'codex.exe']) {
          const p = path.join(bin, plat, name);
          if (isExe(p)) found.push({ p, mtime: fs.statSync(p).mtimeMs });
        }
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0]?.p;
}

const cache = new Map<HarnessId, string>();

export function locate(harness: HarnessId, configured: string): string {
  if (configured) return configured;
  const hit = cache.get(harness);
  if (hit && isExe(hit)) return hit;

  const candidates: (string | undefined)[] =
    harness === 'claude'
      ? [
          fromPath('claude'),
          path.join(home, '.local', 'bin', 'claude'),
          path.join(home, '.claude', 'local', 'claude'),
          '/opt/homebrew/bin/claude',
          '/usr/local/bin/claude',
        ]
      : [
          fromPath('codex'),
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
          codexFromExtensions(),
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        ];

  let found = candidates.find((c): c is string => !!c && isExe(c));
  found ??= fromLoginShell(harness);
  if (!found) {
    throw new Error(
      harness === 'claude'
        ? 'Could not find the claude CLI. Install Claude Code, or set "highwai.claude.path".'
        : 'Could not find the codex CLI. Install Codex (or the ChatGPT VS Code extension), or set "highwai.codex.path".',
    );
  }
  cache.set(harness, found);
  return found;
}
