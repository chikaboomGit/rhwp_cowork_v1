import assert from 'node:assert/strict';
import { test } from 'node:test';
import { joinUrlOf } from '../../packages/desktop/src/links.ts';

test('desktop join links', () => {
  const t = 'AbCdEfGh12345678_-';
  assert.equal(joinUrlOf(`http://192.168.0.10:7700/j/${t}`), `http://192.168.0.10:7700/j/${t}?shell=desktop`);
  assert.equal(joinUrlOf(`  http://10.1.2.3:7701/j/${t}?x=1#frag `), `http://10.1.2.3:7701/j/${t}?shell=desktop`);
  const wrapped = `rhwp-cowork://join?u=${encodeURIComponent(`http://192.168.0.10:7700/j/${t}`)}`;
  assert.equal(joinUrlOf(wrapped), `http://192.168.0.10:7700/j/${t}?shell=desktop`);
  // the session key fragment is kept (and only that)
  const k = 'k'.repeat(40) + '_-A';
  assert.equal(joinUrlOf(`http://192.168.0.10:7700/j/${t}#k=${k}`), `http://192.168.0.10:7700/j/${t}?shell=desktop#k=${k}`);
  const wrappedKey = `rhwp-cowork://join?u=${encodeURIComponent(`http://192.168.0.10:7700/j/${t}#k=${k}`)}`;
  assert.equal(joinUrlOf(wrappedKey), `http://192.168.0.10:7700/j/${t}?shell=desktop#k=${k}`);
  assert.equal(joinUrlOf(`http://192.168.0.10:7700/j/${t}#k=short`), `http://192.168.0.10:7700/j/${t}?shell=desktop`);
  // relay links carry the session's room (0.9.0)
  const relayed = `http://relay.corp:7800/s/0123456789ab/j/${t}#k=${k}`;
  assert.equal(joinUrlOf(relayed), `http://relay.corp:7800/s/0123456789ab/j/${t}?shell=desktop#k=${k}`);
  assert.equal(joinUrlOf(`rhwp-cowork://join?u=${encodeURIComponent(relayed)}`), `http://relay.corp:7800/s/0123456789ab/j/${t}?shell=desktop#k=${k}`);
  // refused: other schemes, other paths, credentials, short tokens, nested schemes
  for (const bad of [
    `http://relay.corp:7800/s/0123456789AB/j/${t}`,
    `http://relay.corp:7800/s/0123/j/${t}`,
    `http://relay.corp:7800/x/0123456789ab/j/${t}`,
    `http://relay.corp:7800/s/0123456789ab/edit/`,
    `https://example.com/j/${t}`,
    `file:///C:/j/${t}`,
    `javascript:alert(1)//j/${t}`,
    `http://192.168.0.10:7700/edit/`,
    `http://192.168.0.10:7700/j/short`,
    `http://user:pw@192.168.0.10:7700/j/${t}`,
    `http://192.168.0.10:7700/j/${t}/../admin`,
    `rhwp-cowork://join?u=${encodeURIComponent('file:///etc/passwd')}`,
    'not a url',
  ]) {
    assert.equal(joinUrlOf(bad), null, bad);
  }
});
