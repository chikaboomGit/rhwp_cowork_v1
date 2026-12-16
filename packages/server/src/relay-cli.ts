// Standalone relay server for development and tests (the product runs it as rhwp-cowork.exe --relay).
//
//   npm run relay -- [--port 7800] [--ports 7801-7899] [--bind 0.0.0.0] [--allow-hosts ...]
//        [--allow-clients ...] [--max-sessions-per-host 3] [--version-policy same]
//        [--manifest-url=https://...] [--editor dir] [--join dir] [--app version]
//        [--vllm-url=http://h:8000 [--vllm-key k | env RHWP_VLLM_KEY] [--vllm-model m] [--train-db f]] [--relay-log-file f] [--relay-log-level debug]
// Serves packages/client/dist and packages/join-page without a hash list (development run).

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LlmGateway, maskKey, type LevelLog, type LlmFetch } from './llm-gateway.ts';
import { createLogFile } from './log-file.ts';
import { makeFetchText, ManifestSource } from './manifest-source.ts';
import { electronRefusesArgs, relayConfig, relayFlags } from './relay-config.ts';
import { RelayServer } from './relay-server.ts';
import { TrainStore } from './train-store.ts';

const repo = resolve(import.meta.dirname, '../../..');
const args = process.argv.slice(2);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const r = relayConfig(args, {}, process.env);
if (!r.ok || relayFlags(args).error) {
  console.error(r.ok ? relayFlags(args).error : r.error);
  process.exit(2);
}
if (electronRefusesArgs(args)) {
  console.warn('warning: rhwp-cowork.exe would not start with these arguments (a URL followed by more arguments); write URLs as --vllm-url=https://...');
}
const app = value('--app') ?? (JSON.parse(readFileSync(join(repo, 'packages/desktop/package.json'), 'utf8')) as { version: string }).version;
const c = r.config;
const RANK = { error: 0, info: 1, debug: 2 };
const llog: LevelLog = c.logFile
  ? createLogFile(resolve(c.logFile), { level: c.logLevel, echo: (l) => console.log(l) })
  : (level, line) => {
      if (RANK[level] <= RANK[c.logLevel]) console.log(`[${new Date().toLocaleTimeString()}] ${level} ${line}`);
    };
const log = (line: string) => llog('info', line);
let llm: LlmGateway | null = null;
if (c.llm) {
  llm = new LlmGateway(c.llm, ((url, init) => fetch(url, init)) as LlmFetch, llog);
  log(`llm ${llm.base}, model ${c.llm.model ?? '(first one the server lists)'}, key ${maskKey(c.llm.key)}, timeout ${c.llm.timeoutMs! / 1000} s, ${c.llm.maxConcurrency} at once`);
  await llm.check();
  setInterval(() => {
    const line = llm?.summary();
    if (line) log(line);
  }, 60_000).unref();
}
// the training record of suggestion choices (--train-db; docs/autocomplete.md 10)
const train = c.train && llm ? TrainStore.open(resolve(c.train.path), { retentionDays: c.train.retentionDays, maxMb: c.train.maxMb, log }) : null;
if (train) {
  log(`train db ${train.path}, keep ${c.train!.retentionDays} days, at most ${c.train!.maxMb} MB`);
  setInterval(() => {
    const line = train.summary();
    if (line) log(line);
  }, 60_000).unref();
}
const relay = new RelayServer({
  port: c.port,
  ports: c.ports,
  bind: c.bind,
  app,
  policy: c.policy,
  roots: { edit: resolve(value('--editor') ?? join(repo, 'packages/client/dist')), join: resolve(value('--join') ?? join(repo, 'packages/join-page')) },
  maxSessionsPerHost: c.maxSessionsPerHost,
  allowHosts: c.allowHosts,
  allowClients: c.allowClients,
  llm,
  train,
  source: c.manifestUrl ? new ManifestSource({ trust: { manifestUrl: c.manifestUrl, allowHttp: false }, fetchText: makeFetchText(fetch), log }) : undefined,
  log,
});
await relay.start();
const stop = async () => {
  await relay.close();
  train?.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
