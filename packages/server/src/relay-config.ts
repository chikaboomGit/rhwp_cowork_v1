// Relay server settings (docs/relay-server.md) from the command line and the settings file.
//   rhwp-cowork.exe --relay [--port 7800] [--ports 7801-7899] [--bind 0.0.0.0] [--version-policy same]
//                   [--max-sessions-per-host 3] [--allow-hosts 10.1.0.0/16,...] [--allow-clients ...]
//                   [--manifest-url https://...]
// The same keys may sit in rhwp-cowork.json under "relayServer" (port, ports, bind, versionPolicy,
// maxSessionsPerHost, allowHosts, allowClients, manifestUrl); the command line wins.
// Shared by the desktop app (--relay), npm run relay (relay-cli.ts) and the tests (the .bat launcher).

import {
  DEFAULT_RELAY_PORT,
  DEFAULT_RELAY_PORTS,
  parseCidrList,
  parsePort,
  parsePortRange,
  type Cidr,
  type PortRange,
  type VersionPolicy,
} from '../../protocol/src/index.ts';

export interface RelayConfig {
  port: number;
  ports: PortRange;
  bind: string;
  policy: VersionPolicy;
  maxSessionsPerHost: number;
  allowHosts: Cidr[];
  allowClients: Cidr[];
  /** Trust server override ('' = none); undefined = the built-in default. */
  manifestUrl?: string;
}

const FLAGS = ['--port', '--ports', '--bind', '--version-policy', '--max-sessions-per-host', '--allow-hosts', '--allow-clients', '--manifest-url'] as const;
type Flag = (typeof FLAGS)[number];

/** Values of the relay flags in `args` (`--flag value` or `--flag=value`); other arguments are ignored. */
export function relayFlags(args: readonly string[]): { values: Partial<Record<Flag, string>>; error?: string } {
  const values: Partial<Record<Flag, string>> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf('=');
    const name = (eq > 0 ? a.slice(0, eq) : a) as Flag;
    if (!FLAGS.includes(name)) continue;
    const v = eq > 0 ? a.slice(eq + 1) : args[i + 1];
    if (v === undefined || (eq < 0 && v.startsWith('--'))) return { values, error: `${name}: 값이 없습니다.` };
    if (eq < 0) i++;
    values[name] = v;
  }
  return { values };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : Array.isArray(v) ? v.join(',') : undefined;
}

export function relayConfig(args: readonly string[], file: Record<string, unknown> = {}): { ok: true; config: RelayConfig } | { ok: false; error: string } {
  const { values, error } = relayFlags(args);
  if (error) return { ok: false, error };
  const pick = (flag: Flag, key: string) => values[flag] ?? str(file[key]);

  const portText = pick('--port', 'port');
  const port = portText === undefined ? DEFAULT_RELAY_PORT : parsePort(portText);
  if (port === null) return { ok: false, error: `--port ${portText}: 1024~65535 사이의 포트 번호여야 합니다.` };

  const rangeText = pick('--ports', 'ports');
  const ports = rangeText === undefined ? DEFAULT_RELAY_PORTS : parsePortRange(rangeText);
  if (!ports) return { ok: false, error: `--ports ${rangeText}: "7801-7899"처럼 1024~65535 안의 범위(최대 1000개)여야 합니다.` };
  if (port >= ports.from && port <= ports.to) return { ok: false, error: `--port ${port}는 --ports ${ports.from}-${ports.to} 범위 밖이어야 합니다.` };

  const bind = pick('--bind', 'bind') ?? '0.0.0.0';
  if (!/^[0-9a-fA-F.:]+$/.test(bind)) return { ok: false, error: `--bind ${bind}: IP 주소여야 합니다.` };

  const policyText = pick('--version-policy', 'versionPolicy') ?? 'same';
  if (policyText === 'verified') return { ok: false, error: '--version-policy verified: 아직 지원하지 않습니다(다른 버전 호스트의 파일을 해시로 확인해 넘기는 단계, docs/relay-server.md). 지금은 same만 씁니다.' };
  if (policyText !== 'same') return { ok: false, error: `--version-policy ${policyText}: same이어야 합니다.` };

  const maxText = pick('--max-sessions-per-host', 'maxSessionsPerHost') ?? '3';
  const max = /^\d{1,3}$/.test(maxText) ? Number(maxText) : NaN;
  if (!(max >= 1 && max <= 100)) return { ok: false, error: `--max-sessions-per-host ${maxText}: 1~100이어야 합니다.` };

  const hostsText = pick('--allow-hosts', 'allowHosts') ?? '';
  const allowHosts = parseCidrList(hostsText);
  if (!allowHosts) return { ok: false, error: `--allow-hosts ${hostsText}: "10.1.0.0/16,10.2.3.4"처럼 IPv4 주소나 대역이어야 합니다.` };
  const clientsText = pick('--allow-clients', 'allowClients') ?? '';
  const allowClients = parseCidrList(clientsText);
  if (!allowClients) return { ok: false, error: `--allow-clients ${clientsText}: "10.1.0.0/16,10.2.3.4"처럼 IPv4 주소나 대역이어야 합니다.` };

  const manifestUrl = pick('--manifest-url', 'manifestUrl');
  return {
    ok: true,
    config: { port, ports, bind, policy: policyText, maxSessionsPerHost: max, allowHosts, allowClients, ...(manifestUrl !== undefined ? { manifestUrl } : {}) },
  };
}

/** Arguments of the start line in rhwp-cowork-relay.bat ("start "" "%~dp0rhwp-cowork.exe" --relay ..."). */
export function batArguments(bat: string): string[] | null {
  const line = bat.split(/\r\n/).find((l) => /^start\s/i.test(l.trim()));
  if (!line) return null;
  const m = /"%~dp0rhwp-cowork\.exe"\s+(.*)$/i.exec(line.trim());
  return m ? m[1]!.split(/\s+/).filter(Boolean) : null;
}
