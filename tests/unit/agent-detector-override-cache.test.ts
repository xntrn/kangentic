/**
 * AgentDetector caches detection results PER OVERRIDE PATH, not as a
 * singleton. The override is per-spawn (project-level `agent.cliPaths`
 * from `<project>/.kangentic/config.json` can differ from the global
 * config), so a single cached result would let the startup sweep's
 * global-config detection silently win for every later spawn, making
 * per-project CLI paths inert.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/main/agent/shared/exec-version', () => ({
  execVersion: vi.fn(async (candidatePath: string) => ({
    stdout: `1.0.0+${candidatePath.split(/[\\/]/).pop()}`,
    stderr: '',
  })),
}));

vi.mock('which', () => ({
  default: vi.fn(async () => {
    throw new Error('not on PATH');
  }),
}));

import { AgentDetector } from '../../src/main/agent/shared/agent-detector';
import { execVersion } from '../../src/main/agent/shared/exec-version';

let tmpDir: string;
let cliA: string;
let cliB: string;

function makeDetector(): AgentDetector {
  return new AgentDetector({
    binaryName: 'fakeagent',
    parseVersion: (raw) => raw,
  });
}

beforeEach(() => {
  vi.mocked(execVersion).mockClear();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'detector-cache-'));
  cliA = path.join(tmpDir, 'cli-a');
  cliB = path.join(tmpDir, 'cli-b');
  fs.writeFileSync(cliA, '');
  fs.writeFileSync(cliB, '');
});

describe('AgentDetector per-override caching', () => {
  it('detects each override path independently instead of replaying the first result', async () => {
    const detector = makeDetector();

    const first = await detector.detect(cliA);
    expect(first).toEqual({ found: true, path: cliA, version: '1.0.0+cli-a' });

    // The old singleton cache returned cli-a here, making the per-project
    // override inert. Each override must resolve to its own binary.
    const second = await detector.detect(cliB);
    expect(second).toEqual({ found: true, path: cliB, version: '1.0.0+cli-b' });
  });

  it('caches per override path (same override does not re-probe)', async () => {
    const detector = makeDetector();

    await detector.detect(cliA);
    await detector.detect(cliB);
    expect(vi.mocked(execVersion)).toHaveBeenCalledTimes(2);

    await detector.detect(cliA);
    await detector.detect(cliB);
    expect(vi.mocked(execVersion)).toHaveBeenCalledTimes(2); // cache hits
  });

  it('getCachedPath/getCachedVersion track the most recent detection (cache hits included)', async () => {
    const detector = makeDetector();

    await detector.detect(cliA);
    expect(detector.getCachedPath()).toBe(cliA);

    await detector.detect(cliB);
    expect(detector.getCachedPath()).toBe(cliB);
    expect(detector.getCachedVersion()).toBe('1.0.0+cli-b');

    // A cache hit still updates "most recent" - the spawn flow consults
    // getCachedPath() right after its own detect() call.
    await detector.detect(cliA);
    expect(detector.getCachedPath()).toBe(cliA);
  });

  it('invalidateCache clears every override entry', async () => {
    const detector = makeDetector();

    await detector.detect(cliA);
    await detector.detect(cliB);
    detector.invalidateCache();
    expect(detector.getCachedPath()).toBeNull();

    await detector.detect(cliA);
    expect(vi.mocked(execVersion)).toHaveBeenCalledTimes(3); // re-probed
  });

  it('concurrent detects for the same override share one probe', async () => {
    const detector = makeDetector();

    const [a1, a2] = await Promise.all([detector.detect(cliA), detector.detect(cliA)]);
    expect(a1).toEqual(a2);
    expect(vi.mocked(execVersion)).toHaveBeenCalledTimes(1);
  });
});
