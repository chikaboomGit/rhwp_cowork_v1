// Relay server settings (docs/relay-server.md) from the command line and the settings file.
//   rhwp-cowork.exe --relay [--port 7800] [--session-port 7801] [--bind 0.0.0.0] [--version-policy same]
//                   [--max-sessions 100] [--max-sessions-per-host 3] [--allow-hosts 10.1.0.0/16,...] [--allow-clients ...]
// 0.9.0: every session is served on one port (by default the registration port, 7800), told apart by
// its room (/s/<room>/...). The old --ports range is still read: its first port becomes --session-port.
//                   [--manifest-url=https://...]
//                   [--vllm-url=http://10.0.0.5:8000] [--vllm-key <key>] [--vllm-model <name>]
//                   [--vllm-timeout 8] [--vllm-max-concurrency 8] [--relay-log-file <path>] [--relay-log-level info]
//                   [--vllm-n 8] [--vllm-temperature 0.7] [--vllm-top-p 0.95] [--vllm-min-p 0] [--vllm-logprobs on|off]
//                   [--suggest-min-support <1-10>] [--suggest-min-prob <0-1>] [--suggest-floor-prob <0-1>]   (docs/autocomplete.md 13)
//                   [--train-db <path> [--train-retention-days 180] [--train-max-mb 2048]]   (needs --vllm-url)
// URL values go after `=` (`--vllm-url=https://...`): on Windows Electron ends the exe before any of
// our code runs (exit code 255, no window, no log) when any argument follows one that looks like a
// URL (electronRefusesArgs). The log flags carry `relay-` so they are not Chromium's --log-file /
// --log-level (the old names are refused with a hint).
// The same keys may sit in rhwp-cowork.json under "relayServer" (port, sessionPort, ports, bind, versionPolicy,
// maxSessions, maxSessionsPerHost, allowHosts, allowClients, manifestUrl, vllmUrl, vllmModel, vllmTimeout,
// vllmMaxConcurrency, vllmN, vllmTemperature, vllmTopP, vllmMinP, vllmLogprobs, suggestMinSupport, suggestMinProb,
// suggestFloorProb, logFile, logLevel, trainDb, trainRetentionDays, trainMaxMb); the command line wins. The model server's key is taken
// from --vllm-key or the environment variable RHWP_VLLM_KEY, never from the settings file.
// Shared by the desktop app (--relay), npm run relay (relay-cli.ts) and the tests (the .bat launcher).

import {
  DEFAULT_RELAY_PORT,
  DEFAULT_RELAY_MAX_SESSIONS,
  parseCidrList,
  parsePort,
  parsePortRange,
  type Cidr,
  type VersionPolicy,
} from '../../protocol/src/index.ts';
import { COMPLETE_MAX_SAMPLES } from '../../protocol/src/index.ts';
import { DEFAULT_SAMPLES, llmBaseUrl, type LlmConfig, type LogLevel, type SuggestPolicy } from './llm-gateway.ts';

export interface RelayConfig {
  port: number;
  /** Port for participants; equal to `port` unless --session-port (or an old --ports) moves them. */
  sessionPort: number;
  maxSessions: number;
  bind: string;
  policy: VersionPolicy;
  maxSessionsPerHost: number;
  allowHosts: Cidr[];
  allowClients: Cidr[];
  /** Trust server override ('' = none); undefined = the built-in default. */
  manifestUrl?: string;
  /** Model server for autocomplete (docs/autocomplete.md); absent = not offered. */
  llm?: LlmConfig;
  /** Training record of suggestion choices (docs/autocomplete.md 10); absent = none. */
  train?: { path: string; retentionDays: number; maxMb: number };
  /** Log file ('' = the default place) and how much goes into it. */
  logFile: string;
  logLevel: LogLevel;
}

const FLAGS = [
  '--port',
  '--session-port',
  '--ports',
  '--max-sessions',
  '--bind',
  '--version-policy',
  '--max-sessions-per-host',
  '--allow-hosts',
  '--allow-clients',
  '--manifest-url',
  '--vllm-url',
  '--vllm-key',
  '--vllm-model',
  '--vllm-timeout',
  '--vllm-max-concurrency',
  '--vllm-n',
  '--vllm-temperature',
  '--vllm-top-p',
  '--vllm-min-p',
  '--vllm-logprobs',
  '--suggest-min-support',
  '--suggest-min-prob',
  '--suggest-floor-prob',
  '--relay-log-file',
  '--relay-log-level',
  '--train-db',
  '--train-retention-days',
  '--train-max-mb',
] as const;
/** Every relay flag (the tests check run_config.ini.example names them all but the old --ports). */
export const RELAY_FLAGS: readonly string[] = FLAGS;
/** Flags of 0.8.0/0.8.1-dev, refused so a launcher written for them does not silently log elsewhere. */
const RENAMED: Record<string, Flag> = { '--log-file': '--relay-log-file', '--log-level': '--relay-log-level' };
type Flag = (typeof FLAGS)[number];

/** Values of the relay flags in `args` (`--flag value` or `--flag=value`); other arguments are ignored. */
export function relayFlags(args: readonly string[]): { values: Partial<Record<Flag, string>>; error?: string } {
  const values: Partial<Record<Flag, string>> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf('=');
    const name = (eq > 0 ? a.slice(0, eq) : a) as Flag;
    const renamed = RENAMED[name];
    if (renamed) return { values, error: `${name}: 이름이 ${renamed}(으)로 바뀌었습니다(Chromium의 같은 이름 옵션과 겹치지 않게).` };
    if (!FLAGS.includes(name)) continue;
    const v = eq > 0 ? a.slice(eq + 1) : args[i + 1];
    if (v === undefined || (eq < 0 && v.startsWith('--'))) return { values, error: `${name}: 값이 없습니다.` };
    if (eq < 0) i++;
    values[name] = v;
  }
  return { values };
}

function str(v: unknown): string | undefined {
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : Array.isArray(v) ? v.join(',') : undefined;
}

/** A decimal number within [lo, hi] (inclusive), or null. */
function decimal(text: string, lo: number, hi: number): number | null {
  if (!/^\d{1,3}(?:\.\d{1,4})?$/.test(text)) return null;
  const v = Number(text);
  return v >= lo && v <= hi ? v : null;
}

const SAMPLING_FLAGS = ['--vllm-n', '--vllm-temperature', '--vllm-top-p', '--vllm-min-p', '--vllm-logprobs', '--suggest-min-support', '--suggest-min-prob', '--suggest-floor-prob'] as const;

/** Sampling and quality bars (docs/autocomplete.md 13); thresholds unset = scores recorded only. */
function samplingConfig(pick: (flag: Flag, key: string) => string | undefined): { llm: Partial<LlmConfig> } | { error: string } {
  const llm: Partial<LlmConfig> = {};
  const nText = pick('--vllm-n', 'vllmN') ?? String(DEFAULT_SAMPLES);
  const n = /^\d{1,2}$/.test(nText) ? Number(nText) : NaN;
  if (!(n >= 1 && n <= COMPLETE_MAX_SAMPLES)) return { error: `--vllm-n ${nText}: 1~${COMPLETE_MAX_SAMPLES}이어야 합니다(한 요청에 뽑는 표본 수).` };
  llm.candidates = n;
  const t = pick('--vllm-temperature', 'vllmTemperature');
  if (t !== undefined) {
    const v = decimal(t, 0, 2);
    if (v === null) return { error: `--vllm-temperature ${t}: 0~2 사이의 수여야 합니다.` };
    llm.temperature = v;
  }
  const tp = pick('--vllm-top-p', 'vllmTopP');
  if (tp !== undefined) {
    const v = decimal(tp, 0.01, 1);
    if (v === null) return { error: `--vllm-top-p ${tp}: 0보다 크고 1 이하인 수여야 합니다.` };
    llm.topP = v;
  }
  const mp = pick('--vllm-min-p', 'vllmMinP');
  if (mp !== undefined) {
    const v = decimal(mp, 0, 1);
    if (v === null) return { error: `--vllm-min-p ${mp}: 0~1 사이의 수여야 합니다(0은 끔).` };
    if (v) llm.minP = v;
  }
  const lp = pick('--vllm-logprobs', 'vllmLogprobs') ?? 'off';
  if (lp !== 'on' && lp !== 'off') return { error: `--vllm-logprobs ${lp}: on 또는 off여야 합니다.` };
  if (lp === 'on') llm.logprobs = true;
  const suggest: SuggestPolicy = {};
  const ms = pick('--suggest-min-support', 'suggestMinSupport');
  if (ms !== undefined) {
    const v = /^\d{1,2}$/.test(ms) ? Number(ms) : NaN;
    if (!(v >= 1 && v <= n)) return { error: `--suggest-min-support ${ms}: 1~${n}(--vllm-n)이어야 합니다.` };
    suggest.minSupport = v;
  }
  for (const [flag, key, name] of [
    ['--suggest-min-prob', 'suggestMinProb', 'minProb'],
    ['--suggest-floor-prob', 'suggestFloorProb', 'floorProb'],
  ] as const) {
    const text = pick(flag, key);
    if (text === undefined) continue;
    const v = decimal(text, 0, 1);
    if (v === null) return { error: `${flag} ${text}: 0~1 사이의 수여야 합니다(토큰 확률의 기하 평균).` };
    if (lp !== 'on') return { error: `${flag}는 --vllm-logprobs on과 함께 써야 합니다(모델 서버가 토큰 확률을 주어야 함).` };
    suggest[name] = v;
  }
  if (Object.keys(suggest).length) llm.suggest = suggest;
  return { llm };
}

export function relayConfig(
  args: readonly string[],
  file: Record<string, unknown> = {},
  env: Record<string, string | undefined> = {},
): { ok: true; config: RelayConfig } | { ok: false; error: string } {
  const { values, error } = relayFlags(args);
  if (error) return { ok: false, error };
  const pick = (flag: Flag, key: string) => values[flag] ?? str(file[key]);

  const portText = pick('--port', 'port');
  const port = portText === undefined ? DEFAULT_RELAY_PORT : parsePort(portText);
  if (port === null) return { ok: false, error: `--port ${portText}: 1024~65535 사이의 포트 번호여야 합니다.` };

  // 0.9.0: every session shares one port. Old launchers' "--ports 7801-7899" keep their firewall
  // opening: the first port of the range becomes the session port.
  let sessionPort = port;
  const sessionText = pick('--session-port', 'sessionPort');
  const rangeText = pick('--ports', 'ports');
  if (sessionText !== undefined) {
    const p = parsePort(sessionText);
    if (p === null) return { ok: false, error: `--session-port ${sessionText}: 1024~65535 사이의 포트 번호여야 합니다.` };
    sessionPort = p;
  } else if (rangeText !== undefined) {
    const range = parsePortRange(rangeText);
    if (!range) return { ok: false, error: `--ports ${rangeText}: "7801-7899"처럼 1024~65535 안의 범위여야 합니다(0.9.0부터는 첫 포트만 씁니다).` };
    sessionPort = range.from;
  }

  const maxSessionsText = pick('--max-sessions', 'maxSessions') ?? String(DEFAULT_RELAY_MAX_SESSIONS);
  const maxSessions = /^\d{1,4}$/.test(maxSessionsText) ? Number(maxSessionsText) : NaN;
  if (!(maxSessions >= 1 && maxSessions <= 1000)) return { ok: false, error: `--max-sessions ${maxSessionsText}: 1~1000이어야 합니다.` };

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

  let llm: LlmConfig | undefined;
  const vllmUrl = pick('--vllm-url', 'vllmUrl');
  if (vllmUrl) {
    if (!llmBaseUrl(vllmUrl)) return { ok: false, error: `--vllm-url ${vllmUrl}: "http://10.0.0.5:8000"처럼 http(s) 주소여야 합니다(아이디·비밀번호·?·# 없이).` };
    const timeoutText = pick('--vllm-timeout', 'vllmTimeout') ?? '8';
    const timeout = /^\d{1,2}$/.test(timeoutText) ? Number(timeoutText) : NaN;
    if (!(timeout >= 1 && timeout <= 60)) return { ok: false, error: `--vllm-timeout ${timeoutText}: 1~60(초)이어야 합니다.` };
    const concText = pick('--vllm-max-concurrency', 'vllmMaxConcurrency') ?? '8';
    const conc = /^\d{1,2}$/.test(concText) ? Number(concText) : NaN;
    if (!(conc >= 1 && conc <= 64)) return { ok: false, error: `--vllm-max-concurrency ${concText}: 1~64이어야 합니다.` };
    const key = values['--vllm-key'] ?? env.RHWP_VLLM_KEY ?? '';
    if (/\s/.test(key)) return { ok: false, error: '--vllm-key: 키에 빈칸이나 줄바꿈이 들어 있습니다.' };
    const model = pick('--vllm-model', 'vllmModel');
    llm = { url: vllmUrl, timeoutMs: timeout * 1000, maxConcurrency: conc, maxPerHost: Math.max(1, Math.min(4, conc)), ...(key ? { key } : {}), ...(model ? { model } : {}) };
    const sampling = samplingConfig(pick);
    if ('error' in sampling) return { ok: false, error: sampling.error };
    Object.assign(llm, sampling.llm);
  } else if (values['--vllm-key'] || values['--vllm-model'] || SAMPLING_FLAGS.some((f) => values[f] !== undefined)) {
    return { ok: false, error: '--vllm-key, --vllm-model, --vllm-n 같은 모델 서버 설정과 --suggest-* 는 --vllm-url과 함께 써야 합니다.' };
  }

  const logLevel = pick('--relay-log-level', 'logLevel') ?? 'info';
  if (logLevel !== 'error' && logLevel !== 'info' && logLevel !== 'debug') return { ok: false, error: `--relay-log-level ${logLevel}: error, info, debug 중 하나여야 합니다.` };
  const logFile = pick('--relay-log-file', 'logFile') ?? '';

  let train: RelayConfig['train'];
  const trainDb = pick('--train-db', 'trainDb');
  if (trainDb) {
    if (!llm) return { ok: false, error: '--train-db는 --vllm-url과 함께 써야 합니다(모델 추천의 선택을 기록함).' };
    const daysText = pick('--train-retention-days', 'trainRetentionDays') ?? '180';
    const days = /^\d{1,4}$/.test(daysText) ? Number(daysText) : NaN;
    if (!(days >= 1 && days <= 3650)) return { ok: false, error: `--train-retention-days ${daysText}: 1~3650(일)이어야 합니다.` };
    const mbText = pick('--train-max-mb', 'trainMaxMb') ?? '2048';
    const mb = /^\d{1,6}$/.test(mbText) ? Number(mbText) : NaN;
    if (!(mb >= 10 && mb <= 100_000)) return { ok: false, error: `--train-max-mb ${mbText}: 10~100000(MB)이어야 합니다.` };
    train = { path: trainDb, retentionDays: days, maxMb: mb };
  } else if (values['--train-retention-days'] || values['--train-max-mb']) {
    return { ok: false, error: '--train-retention-days와 --train-max-mb는 --train-db와 함께 써야 합니다.' };
  }

  return {
    ok: true,
    config: {
      port,
      sessionPort,
      maxSessions,
      bind,
      policy: policyText,
      maxSessionsPerHost: max,
      allowHosts,
      allowClients,
      ...(manifestUrl !== undefined ? { manifestUrl } : {}),
      ...(llm ? { llm } : {}),
      ...(train ? { train } : {}),
      logFile,
      logLevel,
    },
  };
}

/**
 * Electron's own check on Windows (CVE-2018-1000006, electron/shell/app/command_line_args.cc): an
 * argument "looks like a URL" when it has a ':' after at least two characters starting with a letter
 * and no blank (`https://h`, `h.corp:8443`; not `C:\dir`, not `--vllm-url=https://h`).
 */
export function urlLikeArg(a: string): boolean {
  const i = a.indexOf(':');
  if (i < 2) return false;
  const scheme = a.slice(0, i);
  return /^[A-Za-z]/.test(scheme) && !/\s/.test(scheme);
}

/**
 * True when Electron would end the exe at once (exit code 255, before any JavaScript: no window,
 * no log): some argument follows a URL-like one. So a URL, if any, must be the last argument.
 */
export function electronRefusesArgs(args: readonly string[]): boolean {
  return args.slice(0, -1).some(urlLikeArg);
}

/**
 * What rhwp-cowork-relay.bat makes of run_config.ini (user request 2026-12-30; the .bat itself is no longer edited):
 * `name=value` lines, `;` starts a comment, a name without a value is left out. `vllm-key` goes to the exe as
 * RHWP_VLLM_KEY, `manifest-dir` is the .bat's own (version files next to it are moved there), every other name
 * becomes `--name=value`. Keep in step with the .bat's `for /f` loop.
 */
export function runConfigArguments(ini: string): { args: string[]; key: string; manifestDir: string } {
  const out = { args: ['--relay'], key: '', manifestDir: '' };
  for (const line of ini.split(/\r?\n/)) {
    if (!line || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    const name = (eq < 0 ? line : line.slice(0, eq)).toLowerCase();
    const value = eq < 0 ? '' : line.slice(eq + 1);
    if (name === 'vllm-key') out.key = value;
    else if (name === 'manifest-dir') out.manifestDir = value;
    else if (value) out.args.push(`--${name}=${value}`);
  }
  return out;
}
