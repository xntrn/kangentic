/**
 * Unit tests for native WSL session support:
 *  - parseWslUncPath / isWslShell / toWslPath WSL-UNC handling (shared/paths)
 *  - convertWindowsExePath quote-style coverage (single-quoted exe paths are
 *    what quoteArg actually produces for unix-like shells, including WSL)
 *  - Claude command-builder emitting WSL-form paths in the merged settings
 *    (statusLine command, hook commands) and CLI args (--settings) when the
 *    session shell is WSL
 *
 * The merged-settings tests write real files, so the WSL-conversion
 * assertions only make sense where Windows-shaped paths exist: they are
 * win32-gated, mirroring the adaptCommandForShell suite. The POSIX
 * invariance test runs everywhere and guards macOS/Linux from any
 * accidental mangling.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  parseWslUncPath,
  isWslShell,
  toWslPath,
  convertWindowsExePath,
} from '../../src/shared/paths';
import { CommandBuilder } from '../../src/main/agent/adapters/claude';
import { resolveWslGatewayAddress, rewriteLoopbackHostForWsl } from '../../src/main/agent/shared/wsl-network';
import { buildAllowedHosts } from '../../src/main/agent/mcp-http-server';
import { CodexCommandBuilder } from '../../src/main/agent/adapters/codex/command-builder';
import { codexSessionsDirsForToday } from '../../src/main/agent/adapters/codex/session-history-parser';
import { registerResolvedWslHomeUncForTests } from '../../src/main/agent/shared/wsl-home';
import { locateClaudeTranscriptFile } from '../../src/main/agent/adapters/claude/transcript-parser';
import { prefixWslSessionMarker, buildWslReaperScript } from '../../src/main/pty/spawn/wsl-reaper';

describe('parseWslUncPath', () => {
  it('parses \\\\wsl$\\<distro> paths', () => {
    expect(parseWslUncPath('\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\claude')).toEqual({
      distro: 'Ubuntu',
      linuxPath: '/home/dev/.local/bin/claude',
    });
  });

  it('parses \\\\wsl.localhost\\<distro> paths', () => {
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu-24.04\\usr\\local\\bin\\codex')).toEqual({
      distro: 'Ubuntu-24.04',
      linuxPath: '/usr/local/bin/codex',
    });
  });

  it('accepts forward-slash form', () => {
    expect(parseWslUncPath('//wsl$/Ubuntu/home/dev/bin/claude')).toEqual({
      distro: 'Ubuntu',
      linuxPath: '/home/dev/bin/claude',
    });
  });

  it('is case-insensitive on the wsl prefix', () => {
    expect(parseWslUncPath('\\\\WSL.LOCALHOST\\Debian\\opt\\cli')).toEqual({
      distro: 'Debian',
      linuxPath: '/opt/cli',
    });
  });

  it('returns the distro root for a bare distro path', () => {
    expect(parseWslUncPath('\\\\wsl$\\Ubuntu')).toEqual({ distro: 'Ubuntu', linuxPath: '/' });
  });

  it('rejects non-WSL UNC paths', () => {
    expect(parseWslUncPath('\\\\server\\share\\file')).toBeNull();
    expect(parseWslUncPath('\\\\wslx\\Ubuntu\\home')).toBeNull();
  });

  it('rejects drive and POSIX paths', () => {
    expect(parseWslUncPath('C:\\Users\\dev')).toBeNull();
    expect(parseWslUncPath('/usr/local/bin/claude')).toBeNull();
  });

  it('rejects a bare \\\\wsl$ with no distro segment', () => {
    expect(parseWslUncPath('\\\\wsl$')).toBeNull();
    expect(parseWslUncPath('\\\\wsl$\\')).toBeNull();
  });
});

describe('isWslShell', () => {
  it('matches wsl shell specs and display names', () => {
    expect(isWslShell('wsl -d Ubuntu')).toBe(true);
    expect(isWslShell('WSL: Ubuntu')).toBe(true);
    expect(isWslShell('wsl')).toBe(true);
  });

  it('rejects non-WSL shells', () => {
    expect(isWslShell('c:\\windows\\system32\\cmd.exe')).toBe(false);
    expect(isWslShell('powershell')).toBe(false);
    expect(isWslShell('/bin/bash')).toBe(false);
    expect(isWslShell('c:\\program files\\git\\usr\\bin\\bash.exe')).toBe(false);
  });
});

describe('toWslPath WSL-UNC handling', () => {
  it('maps a WSL UNC path to the native Linux path', () => {
    expect(toWslPath('\\\\wsl$\\Ubuntu\\home\\dev\\bin\\claude')).toBe('/home/dev/bin/claude');
    expect(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\dev')).toBe('/home/dev');
  });

  it('still maps drive paths to /mnt/<drive>', () => {
    expect(toWslPath('C:\\Users\\dev\\proj\\status.json')).toBe('/mnt/c/Users/dev/proj/status.json');
    expect(toWslPath('C:/Users/dev/proj/status.json')).toBe('/mnt/c/Users/dev/proj/status.json');
  });

  it('keeps best-effort slash normalization for other UNC shares', () => {
    expect(toWslPath('\\\\server\\share\\file')).toBe('//server/share/file');
  });
});

// convertWindowsExePath has no platform guard -- runs on all platforms
describe('convertWindowsExePath quote styles and WSL UNC', () => {
  it('converts a single-quoted drive exe path for WSL (quoteArg output for unix-like shells)', () => {
    const cmd = "'C:\\Users\\dev\\.local\\bin\\claude.cmd' --print 'hello'";
    expect(convertWindowsExePath(cmd, true)).toBe(
      "/mnt/c/Users/dev/.local/bin/claude.cmd --print 'hello'",
    );
  });

  it('converts a single-quoted drive exe path for Git Bash', () => {
    const cmd = "'C:\\Users\\dev\\.local\\bin\\claude.cmd' --print 'hello'";
    expect(convertWindowsExePath(cmd, false)).toBe(
      "/c/Users/dev/.local/bin/claude.cmd --print 'hello'",
    );
  });

  it('re-quotes a single-quoted converted path containing spaces', () => {
    const cmd = "'C:\\Program Files\\claude\\claude.exe' --print 'x'";
    expect(convertWindowsExePath(cmd, true)).toBe(
      "'/mnt/c/Program Files/claude/claude.exe' --print 'x'",
    );
  });

  it('maps an unquoted WSL UNC exe path to the native Linux path', () => {
    const cmd = '\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\claude --resume abc';
    expect(convertWindowsExePath(cmd, true)).toBe('/home/dev/.local/bin/claude --resume abc');
  });

  it('maps a single-quoted WSL UNC exe path to the native Linux path', () => {
    const cmd = "'\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\claude' --print 'x'";
    expect(convertWindowsExePath(cmd, true)).toBe("/home/dev/.local/bin/claude --print 'x'");
  });

  it('maps a double-quoted WSL UNC exe path to the native Linux path', () => {
    const cmd = '"\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\claude" --print "x"';
    expect(convertWindowsExePath(cmd, true)).toBe('/home/dev/.local/bin/claude --print "x"');
  });

  it('does NOT strip the WSL UNC prefix for non-WSL shells (Git Bash cannot exec into a distro)', () => {
    const cmd = '\\\\wsl$\\Ubuntu\\home\\dev\\bin\\claude --print "x"';
    expect(convertWindowsExePath(cmd, false)).toBe('//wsl$/Ubuntu/home/dev/bin/claude --print "x"');
  });
});

describe('Claude merged settings for WSL sessions', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-wsl-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function buildSession(shell?: string) {
    const builder = new CommandBuilder();
    const sessionDir = path.join(tmpDir, '.kangentic', 'sessions', 'wsl-sess');
    const statusOutput = path.join(sessionDir, 'status.json');
    const eventsOutput = path.join(sessionDir, 'events.jsonl');
    fs.mkdirSync(sessionDir, { recursive: true });

    const command = builder.buildClaudeCommand({
      cliPath: '\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\claude',
      taskId: 'wsl-task',
      cwd: tmpDir,
      permissionMode: 'default',
      sessionId: 'wsl-sess',
      statusOutputPath: statusOutput,
      eventsOutputPath: eventsOutput,
      shell,
    });
    const merged = JSON.parse(
      fs.readFileSync(path.join(sessionDir, 'settings.json'), 'utf-8'),
    );
    return { command, merged, statusOutput, eventsOutput };
  }

  // Windows-shaped session paths only exist on win32; on POSIX the same code
  // path is covered by the invariance test below.
  it.runIf(process.platform === 'win32')(
    'statusLine command uses /mnt/<drive> paths when the shell is WSL',
    () => {
      const { merged, statusOutput } = buildSession('wsl -d Ubuntu');
      expect(merged.statusLine.type).toBe('command');
      expect(merged.statusLine.command).toMatch(/^node "\/mnt\/[a-z]\//);
      expect(merged.statusLine.command).toContain(toWslPath(statusOutput));
      expect(merged.statusLine.command).not.toMatch(/[A-Za-z]:[\\/]/);
    },
  );

  it.runIf(process.platform === 'win32')(
    'hook commands use /mnt/<drive> paths when the shell is WSL',
    () => {
      const { merged, eventsOutput } = buildSession('wsl -d Ubuntu');
      const stopEntries = merged.hooks.Stop;
      const hookCommand = stopEntries[stopEntries.length - 1].hooks[0].command;
      expect(hookCommand).toMatch(/^node "\/mnt\/[a-z]\//);
      expect(hookCommand).toContain(toWslPath(eventsOutput));
      expect(hookCommand).not.toMatch(/[A-Za-z]:[\\/]/);
    },
  );

  it.runIf(process.platform === 'win32')(
    '--settings and --mcp-config args are WSL paths when the shell is WSL',
    () => {
      const builder = new CommandBuilder();
      const sessionDir = path.join(tmpDir, '.kangentic', 'sessions', 'mcp-sess');
      const statusOutput = path.join(sessionDir, 'status.json');
      fs.mkdirSync(sessionDir, { recursive: true });

      const command = builder.buildClaudeCommand({
        cliPath: '\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\claude',
        taskId: 'mcp-task',
        cwd: tmpDir,
        permissionMode: 'default',
        sessionId: 'mcp-sess',
        statusOutputPath: statusOutput,
        shell: 'wsl -d Ubuntu',
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:39217/mcp/proj-1',
        mcpServerToken: 'test-token',
      });

      const settingsArg = command.match(/--settings (\S+)/)?.[1];
      const mcpArg = command.match(/--mcp-config (\S+)/)?.[1];
      expect(settingsArg).toBe(toWslPath(path.join(sessionDir, 'settings.json')));
      expect(mcpArg).toBe(toWslPath(path.join(sessionDir, 'mcp.json')));
      expect(settingsArg).toMatch(/^\/mnt\/[a-z]\//);
      expect(mcpArg).toMatch(/^\/mnt\/[a-z]\//);
    },
  );

  it.runIf(process.platform === 'win32')(
    'non-WSL shells keep forward-slash Windows paths (regression)',
    () => {
      const { merged, command } = buildSession('powershell');
      expect(merged.statusLine.command).toMatch(/"[A-Za-z]:\//);
      expect(merged.statusLine.command).not.toContain('/mnt/');
      expect(command).not.toContain('/mnt/');
    },
  );

  it('injects the fullscreen TUI default for a WSL CLI when the distro home is unresolved', () => {
    // A \\wsl$ CLI reads the DISTRO's ~/.claude/settings.json for its /tui
    // choice. When the distro home has not been resolved (no ensureTrust ran
    // in this process), the check treats it as "no explicit choice" - the
    // fullscreen default is injected, matching pre-WSL behavior of never
    // seeing WSL-side preferences. Crucially it must NOT read the WINDOWS
    // settings file for a WSL CLI, so a host-side /tui choice cannot
    // suppress the default for a distro that never chose one.
    const { merged } = buildSession('wsl -d Ubuntu');
    expect(merged.tui).toBe('fullscreen');
  });

  // Runs on ALL platforms: a WSL-labelled shell must never mangle paths that
  // are already POSIX (macOS/Linux hosts, or WSL-side project dirs).
  it('leaves POSIX session paths untouched even when the shell is WSL', () => {
    const posix = buildSession('wsl -d Ubuntu');
    if (process.platform !== 'win32') {
      expect(posix.merged.statusLine.command).toContain(`"${posix.statusOutput}"`);
      const stopEntries = posix.merged.hooks.Stop;
      const hookCommand = stopEntries[stopEntries.length - 1].hooks[0].command;
      expect(hookCommand).toContain(posix.eventsOutput);
    }
    // The exe path is always emitted; the WSL UNC cliPath converts at spawn
    // time (adaptCommandForShell), not here -- builder output keeps it quoted.
    expect(posix.command).toContain('claude');
  });
});

describe('Codex WSL support', () => {
  it('emits -C in /mnt form for WSL shells (new session and resume)', () => {
    const builder = new CodexCommandBuilder();
    const fresh = builder.buildCodexCommand({
      codexPath: '\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\codex',
      taskId: 't1',
      cwd: 'C:\\projects\\repo',
      permissionMode: 'acceptEdits',
      shell: 'wsl -d Ubuntu',
    });
    expect(fresh).toContain('-C /mnt/c/projects/repo');

    const resumed = builder.buildCodexCommand({
      codexPath: '\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\codex',
      taskId: 't1',
      cwd: 'C:\\projects\\repo',
      permissionMode: 'acceptEdits',
      shell: 'wsl -d Ubuntu',
      resume: true,
      sessionId: 'abc123',
    });
    expect(resumed).toContain('resume abc123');
    expect(resumed).toContain('-C /mnt/c/projects/repo');
  });

  it('keeps -C in forward-slash Windows form for non-WSL shells', () => {
    const builder = new CodexCommandBuilder();
    const command = builder.buildCodexCommand({
      codexPath: 'C:\\tools\\codex.exe',
      taskId: 't1',
      cwd: 'C:\\projects\\repo',
      permissionMode: 'acceptEdits',
      shell: 'powershell',
    });
    expect(command).toContain('-C C:/projects/repo');
    expect(command).not.toContain('/mnt/');
  });

  it('rollout scan covers the UNION of Windows home and resolved distro homes', () => {
    // Registration only ever grows - a later detection with a different
    // config must never remove a home from the scan set (the flapping a
    // single "current home" slot allowed).
    registerResolvedWslHomeUncForTests('TestDistro', '\\\\wsl.localhost\\TestDistro\\home\\dev');

    const dirs = codexSessionsDirsForToday();
    expect(dirs.some((d) => d.startsWith(os.homedir()))).toBe(true);
    expect(dirs.some((d) => d.startsWith('\\\\wsl.localhost\\TestDistro\\home\\dev'))).toBe(true);
    for (const dir of dirs) expect(dir).toContain('.codex');
  });
});

describe('WSL orphan reaper', () => {
  it('prefixes WSL commands with the session marker, leaves others untouched', () => {
    const cmd = "'/home/dev/.local/bin/claude' --resume abc";
    expect(prefixWslSessionMarker(cmd, 'wsl -d ubuntu', 'sess-1'))
      .toBe(`KANGENTIC_SESSION=sess-1 ${cmd}`);
    expect(prefixWslSessionMarker(cmd, 'powershell', 'sess-1')).toBe(cmd);
    expect(prefixWslSessionMarker(cmd, '/bin/bash', 'sess-1')).toBe(cmd);
  });

  it('sweep script targets exactly the marked processes', () => {
    const script = buildWslReaperScript('b47c2f10-1234-5678-9abc-def012345678');
    expect(script).toContain('KANGENTIC_SESSION=b47c2f10-1234-5678-9abc-def012345678');
    expect(script).toContain('/proc/[0-9]*/environ');
    expect(script).toContain('kill -9');
    // grep -z: environ records are NUL-separated, not newline-separated.
    expect(script).toContain('grep -qz');
  });
});

describe('Claude transcript location across homes', () => {
  it('finds a transcript in a resolved distro home, slugging the WSL-mapped cwd', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-home-'));
    try {
      registerResolvedWslHomeUncForTests('TranscriptDistro', tmpHome);
      // A WSL claude in a C:\ project sees /mnt/c/... and slugs THAT.
      const cwd = 'C:\\projects\\myrepo';
      const slug = '-mnt-c-projects-myrepo';
      const transcriptDir = path.join(tmpHome, '.claude', 'projects', slug);
      fs.mkdirSync(transcriptDir, { recursive: true });
      const transcript = path.join(transcriptDir, 'abc-123.jsonl');
      fs.writeFileSync(transcript, '');

      expect(locateClaudeTranscriptFile('abc-123', cwd)).toBe(transcript);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('falls back to the Windows-home path when no candidate exists', () => {
    const located = locateClaudeTranscriptFile('no-such-session', 'C:\\projects\\nowhere');
    expect(located.startsWith(os.homedir())).toBe(true);
    expect(located).toContain('.claude');
  });
});

describe('WSL MCP reachability (wsl-network + allowlist)', () => {
  const wslAdapterInterfaces = {
    'Ethernet': [
      { address: '192.168.1.20', family: 'IPv4' as const, internal: false },
    ],
    'vEthernet (WSL (Hyper-V firewall))': [
      { address: 'fe80::1', family: 'IPv6' as const, internal: false },
      { address: '172.29.112.1', family: 'IPv4' as const, internal: false },
    ],
    'Loopback Pseudo-Interface 1': [
      { address: '127.0.0.1', family: 'IPv4' as const, internal: true },
    ],
  } as never;

  it('resolveWslGatewayAddress finds the vEthernet (WSL) IPv4', () => {
    expect(resolveWslGatewayAddress(wslAdapterInterfaces)).toBe('172.29.112.1');
  });

  it('resolveWslGatewayAddress accepts the classic adapter name', () => {
    const interfaces = {
      'vEthernet (WSL)': [{ address: '172.20.0.1', family: 'IPv4' as const, internal: false }],
    } as never;
    expect(resolveWslGatewayAddress(interfaces)).toBe('172.20.0.1');
  });

  it('resolveWslGatewayAddress returns null without a WSL adapter (mirrored mode / no WSL)', () => {
    const interfaces = {
      'Ethernet': [{ address: '192.168.1.20', family: 'IPv4' as const, internal: false }],
    } as never;
    expect(resolveWslGatewayAddress(interfaces)).toBeNull();
    expect(resolveWslGatewayAddress({} as never)).toBeNull();
  });

  it('rewriteLoopbackHostForWsl rewrites loopback hosts, preserving port/path/query', () => {
    expect(rewriteLoopbackHostForWsl('http://127.0.0.1:49157/mcp/proj-1/sess-2', '172.29.112.1'))
      .toBe('http://172.29.112.1:49157/mcp/proj-1/sess-2');
    expect(rewriteLoopbackHostForWsl('http://localhost:8080/mcp?x=1', '172.29.112.1'))
      .toBe('http://172.29.112.1:8080/mcp?x=1');
  });

  it('rewriteLoopbackHostForWsl leaves non-loopback and gateway-less URLs alone', () => {
    expect(rewriteLoopbackHostForWsl('http://192.168.1.5:8080/mcp', '172.29.112.1'))
      .toBe('http://192.168.1.5:8080/mcp');
    expect(rewriteLoopbackHostForWsl('http://127.0.0.1:8080/mcp', null))
      .toBe('http://127.0.0.1:8080/mcp');
    expect(rewriteLoopbackHostForWsl('not a url', '172.29.112.1')).toBe('not a url');
  });

  it('buildAllowedHosts includes the WSL gateway host when resolved', () => {
    const hosts = buildAllowedHosts(49157, {
      bindAddress: '127.0.0.1',
      wslGatewayHost: '172.29.112.1',
    });
    expect(hosts).toContain('172.29.112.1');
    expect(hosts).toContain('172.29.112.1:49157');
  });

  it('mcp.json url is rewritten to the WSL gateway for WSL sessions when a gateway exists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-mcp-'));
    try {
      const sessionDir = path.join(tmp, '.kangentic', 'sessions', 'mcp-wsl');
      fs.mkdirSync(sessionDir, { recursive: true });
      const builder = new CommandBuilder();
      builder.buildClaudeCommand({
        cliPath: '\\\\wsl$\\Ubuntu\\home\\dev\\.local\\bin\\claude',
        taskId: 'mcp-wsl-task',
        cwd: tmp,
        permissionMode: 'default',
        statusOutputPath: path.join(sessionDir, 'status.json'),
        shell: 'wsl -d Ubuntu',
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:49157/mcp/proj-1/sess-1',
        mcpServerToken: 'test-token',
      });
      const mcpJson = JSON.parse(fs.readFileSync(path.join(sessionDir, 'mcp.json'), 'utf-8'));
      const emittedUrl = mcpJson.mcpServers.kangentic.url;
      const gateway = resolveWslGatewayAddress();
      if (gateway) {
        // Machine has a WSL NAT adapter: URL must point at it.
        expect(emittedUrl).toBe(`http://${gateway}:49157/mcp/proj-1/sess-1`);
      } else {
        // No adapter (CI, mirrored mode): loopback preserved.
        expect(emittedUrl).toBe('http://127.0.0.1:49157/mcp/proj-1/sess-1');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
