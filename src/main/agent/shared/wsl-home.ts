import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Distro home directories as Windows UNC paths, keyed by distro name.
 * One `wslpath` round-trip per distro per app run. The resolved-value map
 * feeds the synchronous peek below.
 *
 * Shared by every consumer that needs to reach files inside a WSL distro's
 * home from the Windows side: claude's trust pre-seeding and TUI-preference
 * check, codex's rollout-file tailing, and any future adapter whose CLI is
 * configured by its \\wsl$ UNC path.
 */
const wslHomeUncCache = new Map<string, Promise<string>>();
const wslHomeUncResolved = new Map<string, string>();

/**
 * Resolve a distro's `$HOME` as a Windows-visible UNC path
 * (e.g. `\\wsl.localhost\Ubuntu\home\dev`) via `wslpath -w`.
 */
export function resolveWslHomeUnc(distro: string): Promise<string> {
  let cached = wslHomeUncCache.get(distro);
  if (!cached) {
    cached = execFileAsync(
      'wsl.exe',
      ['-d', distro, '--', 'sh', '-c', 'wslpath -w "$HOME"'],
      { timeout: 15000, windowsHide: true },
    ).then(({ stdout }) => {
      const home = stdout.trim();
      if (!home) throw new Error(`empty wslpath output for distro ${distro}`);
      wslHomeUncResolved.set(distro, home);
      return home;
    });
    // Do not cache failures - a stopped distro can succeed on retry.
    cached.catch(() => wslHomeUncCache.delete(distro));
    wslHomeUncCache.set(distro, cached);
  }
  return cached;
}

/**
 * Synchronous peek at an already-resolved distro home (Windows UNC path).
 * Returns null when no resolution has completed yet. Exists for callers on
 * a synchronous path that run AFTER some earlier async step warmed the
 * cache (ensureTrust for claude, detect() for codex) - a null simply means
 * "behave as before the WSL support".
 */
export function getResolvedWslHomeUnc(distro: string): string | null {
  return wslHomeUncResolved.get(distro) ?? null;
}
