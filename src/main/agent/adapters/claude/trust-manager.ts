import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { toForwardSlash, toWslPath, parseWslUncPath } from '../../../../shared/paths';
import { createSerialLock } from '../../shared/relocation-utils';

const execFileAsync = promisify(execFile);

// Module-level promise chain serializing all ~/.claude.json access.
// Both ensureWorktreeTrust and ensureMcpServerTrust target the same file,
// so one lock covers both. Prevents concurrent read-modify-write races
// when multiple tasks are spawned simultaneously. The WSL-side file is a
// different physical file but shares this lock - trust writes are rare
// and short, so the over-serialization is harmless.
export const withClaudeJsonLock = createSerialLock();

/**
 * Where the spawned claude actually reads its `~/.claude.json`, and how a
 * project path must be keyed inside it.
 *
 * A claude configured by its WSL UNC path (`\\wsl$\<distro>\...`) runs INSIDE
 * the distro: it reads the DISTRO's `~/.claude.json` and looks projects up by
 * the path as it sees them (`/mnt/c/...`), so trust written to the Windows
 * file under `C:/...` never suppresses its prompt. The target captures both
 * the file location (reachable from Windows through the `\\wsl$` share) and
 * the key mapping.
 */
export interface TrustTarget {
  /** Absolute path of the `.claude.json` to edit (Windows or \\wsl$ UNC). */
  claudeJsonPath: string;
  /** Map a Windows project path to the key claude will look up. */
  projectKey: (projectPath: string) => string;
}

/** Default target: the Windows-side (host) ~/.claude.json. */
function hostTrustTarget(): TrustTarget {
  return {
    claudeJsonPath: path.join(os.homedir(), '.claude.json'),
    projectKey: (p) => toForwardSlash(path.resolve(p)),
  };
}

/**
 * The distro home directories, as Windows UNC paths, keyed by distro name.
 * One `wslpath` round-trip per distro per app run. The resolved-value map
 * feeds the synchronous peek below.
 */
const wslHomeUncCache = new Map<string, Promise<string>>();
const wslHomeUncResolved = new Map<string, string>();

/**
 * Resolve a distro's `$HOME` as a Windows-visible UNC path
 * (e.g. `\\wsl.localhost\Ubuntu\home\dev`) via `wslpath -w`.
 */
function resolveWslHomeUnc(distro: string): Promise<string> {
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
 * a synchronous path (the command-builder's TUI-preference check) that run
 * AFTER ensureTrust resolved the home during the same spawn - by then the
 * value is cached; a null simply means "behave as before the WSL support".
 */
export function getResolvedWslHomeUnc(distro: string): string | null {
  return wslHomeUncResolved.get(distro) ?? null;
}

/**
 * Pick the trust target for the claude CLI at `cliPath`. A WSL UNC path
 * targets that distro's own `~/.claude.json` with `/mnt/<drive>` project
 * keys; anything else (including null, when detection has not run) targets
 * the Windows file. Falls back to the Windows file when the distro home
 * cannot be resolved (e.g. WSL not running) - claude then shows its own
 * trust prompt, which is degraded but not broken.
 */
export async function resolveTrustTarget(cliPath: string | null): Promise<TrustTarget> {
  const wslUnc = cliPath ? parseWslUncPath(cliPath) : null;
  if (!wslUnc) return hostTrustTarget();
  try {
    const homeUnc = await resolveWslHomeUnc(wslUnc.distro);
    return {
      claudeJsonPath: path.join(homeUnc, '.claude.json'),
      projectKey: (p) => toWslPath(toForwardSlash(path.resolve(p))),
    };
  } catch (err) {
    console.warn(
      `[trust] could not resolve WSL home for distro ${wslUnc.distro}; falling back to host ~/.claude.json:`,
      (err as Error).message,
    );
    return hostTrustTarget();
  }
}

/**
 * Pre-populate Claude Code's trust entry for a worktree path so the
 * "Is this a project you trust?" prompt is skipped when spawning an agent.
 *
 * Claude Code stores per-directory trust in ~/.claude.json under
 * `projects[<resolved-path>].hasTrustDialogAccepted`. `target` selects
 * WHICH ~/.claude.json (host or WSL distro) - see TrustTarget.
 */
export async function ensureWorktreeTrust(worktreePath: string, target?: TrustTarget): Promise<void> {
  const resolvedTarget = target ?? hostTrustTarget();
  return withClaudeJsonLock(() => ensureWorktreeTrustSync(worktreePath, resolvedTarget));
}

function ensureWorktreeTrustSync(worktreePath: string, target: TrustTarget): void {
  const claudeJsonPath = target.claudeJsonPath;
  const resolvedPath = target.projectKey(worktreePath);

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf-8'));
  } catch {
    data = {};
  }

  if (!data.projects || typeof data.projects !== 'object') {
    data.projects = {};
  }
  const projects = data.projects as Record<string, Record<string, unknown>>;

  // Already trusted - nothing to do
  if (projects[resolvedPath]?.hasTrustDialogAccepted === true) {
    return;
  }

  // Copy MCP server approvals from the parent project entry if it exists.
  // The parent project is the repo root (worktree paths live under
  // .kangentic/worktrees/). Works identically for /mnt/<drive> keys.
  let parentMcpServers: string[] = [];
  const markerIdx = resolvedPath.indexOf('/.kangentic/worktrees/');
  if (markerIdx !== -1) {
    const parentPath = resolvedPath.substring(0, markerIdx);
    const parentEntry = projects[parentPath];
    if (parentEntry && Array.isArray(parentEntry.enabledMcpjsonServers)) {
      parentMcpServers = parentEntry.enabledMcpjsonServers as string[];
    }
  }

  projects[resolvedPath] = {
    allowedTools: [],
    enabledMcpjsonServers: parentMcpServers,
    disabledMcpjsonServers: [],
    ...(projects[resolvedPath] || {}),
    hasTrustDialogAccepted: true,
  };

  fs.writeFileSync(claudeJsonPath, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Ensure the "kangentic" MCP server is listed in enabledMcpjsonServers
 * for a project path so Claude Code auto-enables it without prompting.
 *
 * Called for all sessions (main repo and worktrees). `target` selects
 * WHICH ~/.claude.json (host or WSL distro) - see TrustTarget.
 */
export async function ensureMcpServerTrust(projectPath: string, target?: TrustTarget): Promise<void> {
  const resolvedTarget = target ?? hostTrustTarget();
  return withClaudeJsonLock(() => ensureMcpServerTrustSync(projectPath, resolvedTarget));
}

function ensureMcpServerTrustSync(projectPath: string, target: TrustTarget): void {
  const claudeJsonPath = target.claudeJsonPath;
  const resolvedPath = target.projectKey(projectPath);

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf-8'));
  } catch {
    data = {};
  }

  if (!data.projects || typeof data.projects !== 'object') {
    data.projects = {};
  }
  const projects = data.projects as Record<string, Record<string, unknown>>;

  if (!projects[resolvedPath]) {
    projects[resolvedPath] = {};
  }

  const entry = projects[resolvedPath];
  const enabledServers = Array.isArray(entry.enabledMcpjsonServers)
    ? entry.enabledMcpjsonServers as string[]
    : [];

  if (enabledServers.includes('kangentic')) {
    return; // Already trusted
  }

  entry.enabledMcpjsonServers = [...enabledServers, 'kangentic'];
  fs.writeFileSync(claudeJsonPath, JSON.stringify(data, null, 2), 'utf-8');
}
