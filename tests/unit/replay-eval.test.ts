// Replay evaluation of suggestion settings (scripts/replay-eval.ts, docs/autocomplete-data.md 7).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { LlmGateway, type LlmFetch } from '../../packages/server/src/llm-gateway.ts';
import type { EventRow } from '../../scripts/export-training.ts';
import { ask, casesOf, evaluate, formatReport, hits, parseCli, type Answer } from '../../scripts/replay-eval.ts';

const row = (over: Partial<EventRow>): EventRow => ({
  id: 1, ts: 1, session: 's', user: 'u', model: 'm', prompt_version: 1, prefix: '정기 회의', suffix: '', raw: ' 결과를 보고함.',
  shown: ' 결과를 보고함.', outcome: 'accepted', kept: 1, undone: 0, typed_match: null, followup: null, first_ms: 1, total_ms: 2,
  finish: 'stop', candidates: null, rank: null, ...over,
});

test('cases: the kept suggestion or what was written instead; newest first kept by limit', () => {
  const cs = casesOf([row({}), row({ outcome: 'dismissed', kept: null, undone: null, followup: '결과를 정리함.' }), row({ outcome: 'dismissed', kept: null, undone: null }), row({ shown: ' 셋째임.' })], 2);
  assert.deepEqual(cs.map((c) => c.ref), ['결과를 정리함.', ' 셋째임.']);
  assert.ok(hits(' 결과를 보고함.', '결과를'));
  assert.ok(hits('결과를', ' 결과를 보고함.'));
  assert.ok(!hits(' 검토함.', '결과를'));
  assert.ok(!hits('', '결과'));
});

test('evaluate: lines, hits at 1/3/5, first word, latency; failures counted', () => {
  const cases = [
    { ctx: { prefix: '정기 회의', suffix: '' }, ref: '결과를 보고함.' },
    { ctx: { prefix: '정기 회의', suffix: '' }, ref: '관련 자료임.' },
    { ctx: { prefix: '정기 회의', suffix: '' }, ref: '아무것도.' },
  ];
  const s = (raw: string) => ({ raw, finish: 'stop' });
  const answers: Array<Answer | null> = [
    { samples: [s(' 결과를 보고함.'), s(' 검토 의견임.'), s(' 관련 자료임.')], streamed: [0, 1, 2], firstMs: 100, totalMs: 300 },
    { samples: [s(' 결과를 보고함.'), s(' 검토 의견임.'), s(' 기타 내용임.'), s(' 관련 자료임.')], streamed: [0, 1, 2], firstMs: 200, totalMs: 500 },
    null,
  ];
  const r = evaluate(cases, answers, {});
  assert.equal(r.failed, 1);
  assert.deepEqual(r.lines, [0, 0, 0, 1, 1, 0]);
  assert.equal(r.hit1, 1);
  assert.equal(r.hit3, 1);
  assert.equal(r.hit5, 2, 'the second one is fourth');
  assert.equal(r.word1, 1);
  const out = formatReport(r, 'n 8');
  assert.match(out, /reference in top 1 \/ 3 \/ 5\t50% \/ 50% \/ 100%/);
  assert.match(out, /first token ms median \/ p90\t200 \/ 200/);
  assert.doesNotMatch(out, /결과|관련/, 'numbers only');
});

test('command line: key only from the environment, bars need log probabilities for --min-prob', () => {
  const c = parseCli(['t.sqlite', '--vllm-url=http://h:8000', '--n', '10', '--logprobs', 'on', '--min-prob', '0.3', '--min-support', '2', '--limit', '50'], { RHWP_VLLM_KEY: 'k' });
  assert.equal(c.llm.key, 'k');
  assert.equal(c.llm.candidates, 10);
  assert.deepEqual(c.pick, { minSupport: 2, minProb: 0.3 });
  assert.equal(c.limit, 50);
  assert.throws(() => parseCli(['t.sqlite', '--vllm-url=http://h', '--min-prob', '0.3']), /--logprobs on/);
  assert.throws(() => parseCli(['t.sqlite', '--vllm-url=http://h', '--vllm-key', 'x']), /unknown argument: --vllm-key/);
  assert.throws(() => parseCli(['t.sqlite']), /--vllm-url/);
  assert.throws(() => parseCli(['t.sqlite', '--vllm-url=http://h', '--n', '11']), /--n/);
});

test('ask: samples with their slots and finish reasons through the relay gateway', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'm' }] }));
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      ev({ choices: [{ index: 1, delta: { content: ' 검토 의견임.' }, finish_reason: 'stop', logprobs: { content: [{ logprob: -0.1 }] } }] });
      ev({ choices: [{ index: 0, delta: { content: ' 결과를' } }] });
      ev({ choices: [{ index: 0, delta: { content: ' 보고함.' }, finish_reason: 'stop' }] });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const g = new LlmGateway({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model: 'm', candidates: 2, logprobs: true }, ((u, i) => fetch(u, i)) as LlmFetch);
    const a = (await ask(g, { prefix: '정기 회의', suffix: '' }))!;
    assert.deepEqual(a.streamed, [1, 0], 'the first visible text streams first');
    assert.equal(a.samples[0]!.raw, ' 결과를 보고함.');
    assert.equal(a.samples[1]!.finish, 'stop');
    assert.equal(a.samples[1]!.lpN, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
