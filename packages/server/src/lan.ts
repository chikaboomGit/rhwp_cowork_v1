// LAN addresses for the invite link: private IPv4 addresses, virtual adapters last.

import { networkInterfaces } from 'node:os';

export interface LanAddress {
  name: string;
  address: string;
  virtual: boolean;
}

const VIRTUAL = /vEthernet|VMware|VirtualBox|Hyper-V|WSL|Docker|vboxnet|virbr|^br-|^veth|Tailscale|ZeroTier|Npcap|Loopback|TAP-|Bluetooth/i;

export function isPrivateIPv4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function listLanAddresses(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const i of list ?? []) {
      if (i.internal || i.family !== 'IPv4') continue;
      if (!isPrivateIPv4(i.address) && !i.address.startsWith('169.254.')) continue;
      out.push({ name, address: i.address, virtual: VIRTUAL.test(name) || i.address.startsWith('169.254.') });
    }
  }
  const rank = (a: LanAddress) => (a.virtual ? 2 : 0) + (a.address.startsWith('192.168.') || a.address.startsWith('10.') ? 0 : 1);
  return out.sort((x, y) => rank(x) - rank(y));
}

export function primaryLanAddress(preferred?: string): string {
  const all = listLanAddresses();
  if (preferred && all.some((a) => a.address === preferred)) return preferred;
  return all[0]?.address ?? '127.0.0.1';
}
