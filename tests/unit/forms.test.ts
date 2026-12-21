// Forms (양식, packages/server/src/forms.ts): the JSON file, the forms folder, "양식으로 저장" on the host
// (never for DRM documents), "양식으로 시작" and the relay's forms (hosts only, download only).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseCidrList, relayRoute } from '../../packages/protocol/src/index.ts';
import { cleanFormName, encodeForm, listForms, parseForm, readForm, saveForm } from '../../packages/server/src/forms.ts';
import { startHost } from '../../packages/server/src/index.ts';
import { RelayServer } from '../../packages/server/src/relay-server.ts';

const repo = resolve(import.meta.dirname, '../..');
/** Looks like an HWPX package (zip magic); forms never open it. */
const HWPX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5, 5, 5]);

function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
  });
}

test('form names become Windows file names', () => {
  assert.equal(cleanFormName('  주간 보고  '), '주간 보고');
  assert.equal(cleanFormName('a/b\\c:d*e?"f"<g>|h'), 'a b c d e f g h');
  assert.equal(cleanFormName('보고서...'), '보고서');
  assert.equal(cleanFormName('x'.repeat(100))!.length, 60);
  assert.equal(cleanFormName('  '), null);
  assert.equal(cleanFormName(5), null);
});

test('a form file is checked: format, size, hash and an HWPX package', () => {
  const text = encodeForm('주간 보고', HWPX, 1000);
  const f = parseForm(text)!;
  assert.deepEqual([f.id, f.name, f.createdAt, f.size, [...f.bytes]], ['주간 보고', '주간 보고', 1000, HWPX.length, [...HWPX]]);
  const o = JSON.parse(text) as Record<string, unknown>;
  const changed = (patch: Record<string, unknown>) => parseForm(JSON.stringify({ ...o, ...patch }));
  assert.equal(changed({ sha256: '0'.repeat(64) }), null, 'hash');
  assert.equal(changed({ size: HWPX.length + 1 }), null, 'size');
  assert.equal(changed({ format: 'other' }), null, 'format');
  assert.equal(changed({ data: Buffer.from(HWP).toString('base64'), size: HWP.length }), null, 'HWP (not HWPX) is refused');
  assert.equal(parseForm('not json'), null);
});

test('forms folder: save, list, read, same name only when replacing, no paths outside', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cowork-forms-')), 'forms');
  assert.deepEqual(listForms(dir), [], 'a missing folder has no forms');
  const a = saveForm(dir, '회의록', HWPX, { createdAt: 5 });
  assert.ok(a.ok && existsSync(a.path) && a.id === '회의록');
  assert.deepEqual(saveForm(dir, '회의록', HWPX), { ok: false, reason: 'exists' });
  assert.ok(saveForm(dir, '회의록', HWPX, { replace: true }).ok);
  assert.ok(saveForm(dir, '가 보고', HWPX).ok);
  assert.deepEqual(saveForm(dir, '  ', HWPX), { ok: false, reason: 'name' });
  assert.deepEqual(saveForm(dir, 'hwp', HWP), { ok: false, reason: 'size' }, 'only HWPX documents');
  assert.equal(saveForm(dir, 'CON', HWPX).ok && readForm(dir, 'CON_')?.name, 'CON', 'Windows device names get a "_"');
  writeFileSync(join(dir, 'broken.json'), '{"format":"rhwp-cowork-form"}');
  assert.deepEqual(
    listForms(dir).map((f) => f.name),
    ['가 보고', '회의록', 'CON'],
    'by name; broken files are left out',
  );
  assert.equal(readForm(dir, '../forms/회의록'), null);
  assert.equal(readForm(dir, 'nope'), null);
});

test('host: "양식으로 저장" writes a form (host admin API), never for DRM documents; "양식으로 시작" starts from it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-forms-host-'));
  const formsDir = join(root, 'forms');
  const docPath = join(root, '보고서.hwpx');
  writeFileSync(docPath, HWPX);
  const common = { sessionsRoot: join(root, 'sessions'), editorDir: join(repo, 'packages/client/dist'), joinDir: join(repo, 'packages/join-page'), port: 0, bind: '127.0.0.1', formsDir };
  const admin = async (port: number, key: string, action: string, body?: unknown) =>
    (await (
      await fetch(`http://127.0.0.1:${port}/api/admin/${action}`, { method: body ? 'POST' : 'GET', headers: { 'x-admin-key': key }, body: body ? JSON.stringify(body) : undefined })
    ).json()) as Record<string, unknown>;

  const host = await startHost({ docPath, ...common });
  try {
    assert.equal((await admin(host.port, host.auth.adminKey, 'state')).forms, true);
    assert.equal((await admin(host.port, host.auth.adminKey, 'form', { name: '  ' })).ok, false);
    const r = await admin(host.port, host.auth.adminKey, 'form', { name: '주간 보고' });
    assert.equal(r.ok, true, String(r.error));
    assert.deepEqual([...readForm(formsDir, '주간 보고')!.bytes], [...HWPX], 'the current document');
    assert.equal((await admin(host.port, host.auth.adminKey, 'form', { name: '주간 보고' })).exists, true);
    assert.equal((await admin(host.port, host.auth.adminKey, 'form', { name: '주간 보고', replace: true })).ok, true);
  } finally {
    await host.close();
  }

  // a document taken from Hangul (DRM): no forms
  const drm = await startHost({ docPath, docBytes: HWPX, ...common });
  try {
    assert.equal((await admin(drm.port, drm.auth.adminKey, 'state')).forms, false);
    const r = await admin(drm.port, drm.auth.adminKey, 'form', { name: '보안 문서' });
    assert.equal(r.ok, false);
    assert.equal(readForm(formsDir, '보안 문서'), null);
  } finally {
    await drm.close();
  }

  // a new document from the form (HWPX template, saved to the chosen .hwpx)
  const form = readForm(formsDir, '주간 보고')!;
  const fromForm = await startHost({ blank: { template: form.bytes, savePath: join(root, '주간 보고_1.hwpx'), form: form.name }, ...common });
  try {
    assert.deepEqual(fromForm.hub.doc, { name: '주간 보고_1.hwpx', format: 'hwpx' });
  } finally {
    await fromForm.close();
  }
});

test('relay: forms for host addresses only, checked and rebuilt; nothing to upload', async () => {
  assert.deepEqual(relayRoute('GET', '/relay/forms'), { t: 'forms' });
  assert.deepEqual(relayRoute('GET', `/relay/forms/${encodeURIComponent('주간 보고')}`), { t: 'form', id: '주간 보고' });
  for (const p of ['/relay/forms/..%2Fx', '/relay/forms/a%5Cb', '/relay/forms/.hidden', '/relay/forms/%E0%A4%A']) assert.equal(relayRoute('GET', p), null, p);
  assert.equal(relayRoute('POST', '/relay/forms'), null, 'no uploads');

  const root = mkdtempSync(join(tmpdir(), 'cowork-forms-relay-'));
  const formsDir = join(root, 'forms');
  assert.ok(saveForm(formsDir, '결재 문서', HWPX, { createdAt: 7 }).ok);
  const text = readFileSync(join(formsDir, '결재 문서.json'), 'utf8');
  writeFileSync(join(formsDir, 'tampered.json'), text.replace('"name":"결재 문서"', '"name":"tampered"').replace(/"sha256":"[0-9a-f]+"/, `"sha256":"${'1'.repeat(64)}"`));
  const start = async (allowHosts?: string) => {
    const port = await freePort();
    const relay = new RelayServer({
      port,
      bind: '127.0.0.1',
      app: '0.7.1',
      roots: { edit: join(repo, 'packages/client/dist'), join: join(repo, 'packages/join-page') },
      formsDir,
      ...(allowHosts ? { allowHosts: parseCidrList(allowHosts)! } : {}),
    });
    await relay.start();
    return { relay, port };
  };
  const { relay, port } = await start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const list = (await (await fetch(`${base}/relay/forms`)).json()) as { forms: Array<{ id: string; name: string }> };
    assert.deepEqual(list.forms.map((f) => f.name), ['결재 문서'], 'a file that does not match its hash is not offered');
    const one = await fetch(`${base}/relay/forms/${encodeURIComponent('결재 문서')}`);
    const got = parseForm(await one.text())!;
    assert.deepEqual([got.name, got.createdAt, [...got.bytes]], ['결재 문서', 7, [...HWPX]]);
    assert.equal((await fetch(`${base}/relay/forms/tampered`)).status, 404);
    assert.equal((await fetch(`${base}/relay/forms`, { method: 'POST', body: '{}' })).status, 404);
  } finally {
    await relay.close();
  }
  const closed = await start('10.0.0.0/8');
  try {
    assert.equal((await fetch(`http://127.0.0.1:${closed.port}/relay/forms`)).status, 403, 'not a host address');
  } finally {
    await closed.relay.close();
  }
});
