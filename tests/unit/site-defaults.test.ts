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
  });
});

test('site defaults: another organisation edits the file, a build can override it once', () => {
  withFile({ relayDefault: ' relay.example.org:7900 ', manifestUrl: 'https://trust.example.org/m/' }, (file) => {
    assert.deepEqual(siteDefaults({}, file), { relayDefault: 'relay.example.org:7900', manifestUrl: 'https://trust.example.org/m/', allowHttp: false });
    assert.equal(siteDefaults({ RHWP_RELAY_DEFAULT: '' }, file).relayDefault, '', "'' builds without a default relay");
    assert.equal(siteDefaults({ RHWP_RELAY_DEFAULT: '10.0.0.5' }, file).relayDefault, '10.0.0.5');
    assert.deepEqual(trustConfig({ RHWP_MANIFEST_URL: '' }, file), { manifestUrl: '', allowHttp: false });
  });
  withFile({}, (file) => assert.deepEqual(siteDefaults({}, file), { relayDefault: '', manifestUrl: '', allowHttp: false }));
});

test('site defaults: wrong values stop the build', () => {
  withFile({ relayDefault: 'http://relay.example.org/' }, (file) => assert.throws(() => siteDefaults({}, file), /host or host:port/));
  withFile({ manifestUrl: 'http://trust.example.org/' }, (file) => {
    assert.throws(() => siteDefaults({}, file), /https/);
    assert.equal(siteDefaults({ RHWP_MANIFEST_ALLOW_HTTP: '1' }, file).allowHttp, true);
  });
  withFile({ manifestUrl: 'http://trust.example.org/', manifestAllowHttp: true }, (file) => assert.equal(siteDefaults({}, file).allowHttp, true));
  withFile({ relayDefault: 7800 }, (file) => assert.throws(() => siteDefaults({}, file), /must be a string/));
  withFile('{ not json', (file) => assert.throws(() => siteDefaults({}, file), /site-defaults\.json/));
});
