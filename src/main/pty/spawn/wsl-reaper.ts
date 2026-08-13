import { execFile } from 'node:child_process';
import path from 'node:path';
import { isWslShell } from '../../../shared/paths';

/**
 * Orphan reaping for WSL sessions.
 *
 * Killing a WSL session's PTY kills `wsl.exe` on the Windows side, but the
 * Linux processes inside the distro survive as orphans - empirically, a
 * codex that hung at boot outlived its PTY by hours, kept holding its
 * session, and made every later `codex resume` of that task hang on a
 * blank terminal.
 *
 * The reaper works by marker, not by name: every WSL spawn command is
 * prefixed with a `KANGENTIC_SESSION=<ptySessionId>` environment assignment
 * (plain POSIX prefix - the variable propagates to the CLI and all its
 * children and is visible in `/proc/<pid>/environ`). Teardown sweeps the
 * distro for processes carrying the marker and SIGKILLs exactly those.
 * No name matching, no collateral damage to unrelated sessions.
 */

/**
 * Prefix a WSL-bound command with the session marker. No-op for non-WSL
 * shells (a POSIX env prefix is not valid cmd/PowerShell syntax, and
 * Windows processes are killed with their ConPTY anyway).
 */
export function prefixWslSessionMarker(command: string, shellName: string, sessionId: string): string {
  if (!isWslShell(shellName)) return command;
  return `KANGENTIC_SESSION=${sessionId} ${command}`;
}

/** Build the POSIX sweep script for a session id (exported for tests). */
export function buildWslReaperScript(sessionId: string): string {
  // Session ids are UUIDs (hex + dashes) - safe to embed. grep -z treats
  // environ's NUL-separated entries as one record; the leading guard keeps
  // a partial-id match impossible because the assignment includes '='.
  return `for e in /proc/[0-9]*/environ; do if grep -qz "KANGENTIC_SESSION=${sessionId}" "$e" 2>/dev/null; then p=\${e#/proc/}; kill -9 "\${p%/environ}" 2>/dev/null; fi; done`;
}

/**
 * Fire-and-forget: kill every process in the session's distro that carries
 * this session's marker. Called after the PTY is killed (or force-killed
 * during graceful shutdown). Harmless when nothing survived - the sweep
 * finds no marker and exits. Non-WSL sessions are a no-op.
 */
export function reapWslSessionProcesses(shell: string | undefined, sessionId: string): void {
  if (process.platform !== 'win32' || !shell || !isWslShell(shell)) return;
  // Shell spec is `wsl -d <distro>` - reuse its distro args verbatim.
  const parts = shell.trim().split(/\s+/);
  const wslExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
  execFile(
    wslExe,
    [...parts.slice(1), '--', 'bash', '-c', buildWslReaperScript(sessionId)],
    { timeout: 15000, windowsHide: true },
    (error) => {
      if (error) {
        console.warn(`[wsl-reaper] sweep failed for session ${sessionId.slice(0, 8)}:`, error.message);
      }
    },
  );
}
