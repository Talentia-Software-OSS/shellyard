import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { LanAddress } from '../shared/types.js';
import type { Subnet } from './x509.js';

// The addresses phone access may listen on, and the senders it answers.
//
// It listens on one address the user picks, never on every interface: Wi-Fi or Ethernet on a
// private network, or Tailscale. The subnet of that address is all it answers, and all the root
// made for it vouches for (x509.ts).

export function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function intToIpv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');
}

function mask(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

/** The network `ip` is on, given the length of its prefix. */
export function subnetOf(ip: string, prefix: number): Subnet {
  const n = ipv4ToInt(ip);
  if (n === null) throw new Error(`Not an IPv4 address: ${ip}`);
  return { ip: intToIpv4((n & mask(prefix)) >>> 0), prefix };
}

export function inSubnet(ip: string, subnet: Subnet): boolean {
  const n = ipv4ToInt(ip);
  const base = ipv4ToInt(subnet.ip);
  return n !== null && base !== null && ((n & mask(subnet.prefix)) >>> 0) === ((base & mask(subnet.prefix)) >>> 0);
}

export function subnetText(s: Subnet): string {
  return `${s.ip}/${s.prefix}`;
}

export function parseSubnet(text: string): Subnet | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(text);
  if (!m || ipv4ToInt(m[1]!) === null || Number(m[2]) > 32) return null;
  return subnetOf(m[1]!, Number(m[2]));
}

/** The private ranges (RFC 1918) and link-local. Carrier-grade NAT (100.64/10) is not one of them. */
const PRIVATE: Subnet[] = [
  { ip: '10.0.0.0', prefix: 8 },
  { ip: '172.16.0.0', prefix: 12 },
  { ip: '192.168.0.0', prefix: 16 },
  { ip: '169.254.0.0', prefix: 16 },
];
const TAILSCALE: Subnet = { ip: '100.64.0.0', prefix: 10 };

export function isPrivateIPv4(ip: string): boolean {
  return PRIVATE.some((r) => inSubnet(ip, r));
}

/** The address of a sender, as IPv4 (a listener on an IPv4 address may still report it mapped). */
export function remoteIPv4(address: string | undefined): string | null {
  if (!address) return null;
  const v4 = address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address;
  return ipv4ToInt(v4) === null ? null : v4;
}

/** A Host header phone access answers: an IPv4 address and its port, never a name. */
export function isLanHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const m = /^([0-9.]+):(\d{1,5})$/.exec(host);
  return m !== null && Number(m[2]) === port && ipv4ToInt(m[1]!) !== null;
}

// Adapters that are not the network a phone is on: virtual switches (WSL, Hyper-V, Docker,
// VirtualBox, VMware), tunnels and the like. They are still listed, after the others.
const VIRTUAL = /vethernet|virtual|vmware|vmnet|vbox|docker|wsl|hyper-v|default switch|^br-|^virbr|^veth|^bridge|^utun|^awdl|^llw|bluetooth|loopback|npcap/i;
const PHYSICAL = /wi-?fi|wlan|wireless|^wl|^en\d|^eth|^enp|^eno|^ens|ethernet/i;

function rank(name: string): number {
  if (VIRTUAL.test(name)) return 2;
  return PHYSICAL.test(name) ? 0 : 1;
}

/** An address phone access may listen on, with the subnet it then answers. */
export interface LanInterface extends LanAddress {
  network: Subnet;
}

/**
 * The network an address of an adapter is on, as far as phone access goes: the adapter's own
 * subnet, never wider than the private range it is in. Null for an address phone access does
 * not use: public, carrier-grade NAT other than Tailscale's adapter, or a lone address (/31, /32)
 * no phone can share.
 */
export function networkOf(name: string, ip: string, prefix: number): Subnet | null {
  if (/tailscale/i.test(name) && inSubnet(ip, TAILSCALE)) return TAILSCALE;
  const range = PRIVATE.find((r) => inSubnet(ip, r));
  if (!range || prefix > 30) return null;
  return subnetOf(ip, Math.max(prefix, range.prefix));
}

function prefixOf(a: NetworkInterfaceInfo): number {
  const fromCidr = a.cidr ? Number(a.cidr.split('/')[1]) : NaN;
  if (Number.isInteger(fromCidr)) return fromCidr;
  const m = ipv4ToInt(a.netmask);
  if (m === null) return 32;
  let bits = 0;
  for (let v = m; v & 0x80000000; v = (v << 1) >>> 0) bits++;
  return bits;
}

/** This computer's addresses phone access may listen on, Wi-Fi and Ethernet first. */
export function lanInterfaces(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): LanInterface[] {
  const found: LanInterface[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if (a.internal || a.family !== 'IPv4') continue;
      const network = networkOf(name, a.address, prefixOf(a));
      if (network && !found.some((f) => f.ip === a.address)) found.push({ name, ip: a.address, subnet: subnetText(network), network });
    }
  }
  return found
    .map((a, i) => ({ a, i, r: rank(a.name) }))
    .sort((x, y) => x.r - y.r || x.i - y.i)
    .map((x) => x.a);
}
