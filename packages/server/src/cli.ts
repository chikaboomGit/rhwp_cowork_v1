// Standalone host for development and tests (the product runs inside Electron).
//
//   node packages/server/src/cli.ts <문서.hwp|hwpx|json> [--port 7700] [--editor dir] [--join dir]
//        [--sessions dir] [--out dir] [--resume sessionDir] [--name 호스트] [--relay 10.0.0.5:7800]
//        [--local-suggest <dictionary.sqlite | :memory:>]   the host's word dictionary (docs/autocomplete.md 9)
//        [--no-approval]   let people in without the host's approval (the desktop app asks by default)
//   node packages/server/src/cli.ts --new <새 문서.hwpx>     start from rhwp's blank document

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LocalSuggest, startHost } from './index.ts';

const repo = resolve(import.meta.dirname, '../../..');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', default: '7700' },
    editor: { type: 'string', default: join(repo, 'packages/client/dist') },
    join: { type: 'string', default: join(repo, 'packages/join-page') },
    sessions: { type: 'string', default: join(homedir(), '.rhwp-cowork', 'sessions') },
    out: { type: 'string' },
    resume: { type: 'string' },
    new: { type: 'string' },
    name: { type: 'string', default: '호스트' },
    app: { type: 'string' },
    relay: { type: 'string' },
    'no-approval': { type: 'boolean' },
    'local-suggest': { type: 'string' },
  },
});

if (!positionals[0] && !values.resume && !values.new) {
  console.error('usage: node packages/server/src/cli.ts <document.hwp|hwpx|json> | --new <new.hwpx> | --resume <sessionDir> [--port 7700]');
  process.exit(2);
}

const host = await startHost({
  docPath: positionals[0] ? resolve(positionals[0]) : undefined,
  resumeDir: values.resume ? resolve(values.resume) : undefined,
  blank: values.new ? { template: new Uint8Array(readFileSync(join(repo, 'vendor/rhwp/saved/blank2010.hwp'))), savePath: resolve(values.new) } : undefined,
  sessionsRoot: resolve(values.sessions),
  outputDir: values.out ? resolve(values.out) : undefined,
  editorDir: resolve(values.editor),
  joinDir: resolve(values.join),
  appExePath: values.app ? resolve(values.app) : undefined,
  port: Number(values.port),
  hostName: values.name,
  appVersion: (JSON.parse(readFileSync(join(repo, 'packages/desktop/package.json'), 'utf8')) as { version: string }).version,
  relay: values.relay,
  approval: !values['no-approval'],
  local: values['local-suggest'] ? LocalSuggest.open(values['local-suggest'] === ':memory:' ? ':memory:' : resolve(values['local-suggest']), { log: (l) => console.log(`[dictionary] ${l}`) }) : null,
  onRelay: (r) => {
    if (r.url) console.log(`중계 링크:   ${r.url}`);
    else if (r.status === 'refused') console.log(`중계 서버가 거절했습니다: ${r.reason}${r.relay ? ` (중계 서버 ${r.relay})` : ''}`);
  },
  log: (line) => console.log(`[${new Date().toLocaleTimeString()}] ${line}`),
});

console.log(`세션 폴더:   ${host.sessionDir}`);
console.log(`호스트 편집: ${host.hostUrl}`);
console.log(`참여 링크:   ${host.inviteUrl()}`);

const stop = async () => {
  console.log('세션을 저장하고 종료합니다...');
  const r = await host.hub.end();
  if (r.path) console.log(`저장: ${r.path}`);
  if (r.error) console.log(`저장하지 못했습니다: ${r.error}`);
  await host.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
