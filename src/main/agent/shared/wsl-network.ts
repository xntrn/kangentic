import os from 'node:os';

/**
 * The Windows host's IPv4 address on the WSL2 NAT vswitch (the
 * "vEthernet (WSL)" adapter; newer builds name it
 * "vEthernet (WSL (Hyper-V firewall))"). From inside a NAT-mode WSL2 distro
 * this address is the default gateway - the ONLY address of the Windows host
 * that is reachable; 127.0.0.1 stays inside the Linux VM.
 *
 * Returns null when the adapter is absent: WSL not installed, macOS/Linux,
 * or Windows 11 mirrored networking mode - where loopback DOES reach the
 * host and no special handling is needed.
 *
 * `interfaces` is injectable for tests; production callers omit it.
 */
export function resolveWslGatewayAddress(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!/vEthernet \(WSL/i.test(name)) continue;
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return null;
}

/**
 * Rewrite a loopback URL host to the WSL vswitch gateway so a client INSIDE
 * a NAT-mode WSL2 distro can reach a server on the Windows host. Returns the
 * URL unchanged when there is no gateway (see resolveWslGatewayAddress - in
 * mirrored mode loopback already works) or when the host is not loopback
 * (a user-configured LAN/VPN host is already externally reachable).
 *
 * `gateway` is injectable for tests; production callers omit it.
 */
export function rewriteLoopbackHostForWsl(
  url: string,
  gateway: string | null = resolveWslGatewayAddress(),
): string {
  if (!gateway) return url;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      parsed.hostname = gateway;
      return parsed.toString();
    }
  } catch {
    // Not a parseable URL - leave it alone.
  }
  return url;
}
