// Organisation defaults baked into the build (site-defaults.json, scripts/site-defaults.mjs).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain ES module without types
import { siteDefaults, trustConfig, SITE_DEFAULTS_FILE } from '../../scripts/site-defaults.mjs';

function withFile(content: unknown, fn: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'rhwp-site-'));
  try {
    const file = join(dir, 'site-defaults.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('site defaults: the repository file holds this organisation’s relay and trust server', () => {
  assert.deepEqual(siteDefaults({}, SITE_DEFAULTS_FILE), {
    relayDefault: 'otmgt.fss.or.kr',
    manifestUrl: 'https://otmgt.fss.or.kr/rhwp/manifests/',
    allowHttp: false,
    updateKeys: [], // updates rest on the trust server's https certificate (user decision 2026-12-30)
  });
});

test('site defaults: another organisation edits the file, a build can override it once', () => {
  withFile({ relayDefault: ' relay.example.org:7900 ', manifestUrl: 'https://trust.example.org/m/' }, (file) => {
    assert.deepEqual(siteDefaults({}, file), { relayDefault: 'relay.example.org:7900', manifestUrl: 'https://trust.example.org/m/', allowHttp: false, updateKeys: [] });
    assert.equal(siteDefaults({ RHWP_RELAY_DEFAULT: '' }, file).relayDefault, '', "'' builds without a default relay");
    assert.equal(siteDefaults({ RHWP_RELAY_DEFAULT: '10.0.0.5' }, file).relayDefault, '10.0.0.5');
    assert.deepEqual(trustConfig({ RHWP_MANIFEST_URL: '' }, file), { manifestUrl: '', allowHttp: false, updateKeys: [] });
  });
  withFile({}, (file) => assert.deepEqual(siteDefaults({}, file), { relayDefault: '', manifestUrl: '', allowHttp: false, updateKeys: [] }));
  const key = 'A'.repeat(43) + '=';
  withFile({ updateKeys: [key] }, (file) => assert.deepEqual(trustConfig({}, file).updateKeys, [key]));
});

test('site defaults: wrong values stop the build', () => {
  withFile({ relayDefault: 'http://relay.example.org/' }, (file) => assert.throws(() => siteDefaults({}, file), /host or host:port/));
  withFile({ manifestUrl: 'http://trust.example.org/' }, (file) => {
    assert.throws(() => siteDefaults({}, file), /https/);
    assert.equal(siteDefaults({ RHWP_MANIFEST_ALLOW_HTTP: '1' }, file).allowHttp, true);
  });
  withFile({ manifestUrl: 'http://trust.example.org/', manifestAllowHttp: true }, (file) => assert.equal(siteDefaults({}, file).allowHttp, true));
  for (const updateKeys of ['x', ['short'], [1]]) withFile({ updateKeys }, (file) => assert.throws(() => siteDefaults({}, file), /updateKeys/));
  withFile({ relayDefault: 7800 }, (file) => assert.throws(() => siteDefaults({}, file), /must be a string/));
  withFile('{ not json', (file) => assert.throws(() => siteDefaults({}, file), /site-defaults\.json/));
});
