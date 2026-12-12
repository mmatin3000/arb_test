import dns from "node:dns";

let applied = false;

/**
 * Node resolves hostnames in the OS's order - typically IPv6 first - and ethers' fetch follows
 * it. On a network whose IPv6 path is broken (ordinary desktops, some VPNs, some ISPs), every
 * RPC call then stalls until its connect timeout and the scanner reports "blind" rounds with no
 * error to explain why. Preferring IPv4 removes that failure mode; every public RPC endpoint
 * serves IPv4. Idempotent, and safe to call at every provider construction site.
 */
export function preferIpv4(): void {
  if (applied) return;
  applied = true;
  dns.setDefaultResultOrder("ipv4first");
}
