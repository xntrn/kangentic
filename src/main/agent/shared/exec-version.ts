import { execFile, exec } from 'node:child_process';
import { promisify } from 'node:util';
import { parseWslUncPath } from '../../../shared/paths';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/**
 * Run `candidatePath --version` and return { stdout, stderr }.
 *
 * On Windows, npm global installs create .cmd shims that require a shell
 * to interpret. We use exec() with a single command string (not execFile
 * with an args array) to avoid Node.js DEP0190 which warns against
 * passing args when shell: true. `windowsHide: true` keeps cmd.exe from
 * briefly flashing a console window for every probe (noticeable in E2E
 * runs where every test launch probes every installed agent CLI).
 *
 * A CLI configured by its WSL UNC path (\\wsl$\<distro>\... or
 * \\wsl.localhost\<distro>\...) is a LINUX executable - Windows cannot run
 * it, so the probe is routed through `wsl.exe -d <distro>` against the
 * native path instead. The UNC path itself names the distro, so no extra
 * configuration is needed. A generous timeout covers the distro cold-boot
 * that the first probe after a reboot may trigger.
 *
 * On macOS/Linux, we use execFile() without a shell for direct execution.
 */
export async function execVersion(
  candidatePath: string,
  timeout = 5000,
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform === 'win32') {
    const wslUnc = parseWslUncPath(candidatePath);
    if (wslUnc) {
      // wsl.exe re-joins its argv into one command line for the distro's
      // default shell, so the path is single-quoted to survive that hop.
      const quotedLinuxPath = `'${wslUnc.linuxPath.replace(/'/g, "'\\''")}'`;
      return execFileAsync(
        'wsl.exe',
        ['-d', wslUnc.distro, '--', quotedLinuxPath, '--version'],
        { timeout: Math.max(timeout, 15000), windowsHide: true },
      );
    }
    // Safe: candidatePath comes from which() or hardcoded fallback paths, never user input
    return execAsync(`"${candidatePath}" --version`, { timeout, windowsHide: true });
  }
  return execFileAsync(candidatePath, ['--version'], { timeout });
}
