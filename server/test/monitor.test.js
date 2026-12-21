'use strict';
// AI 답변 수집·지표 테스트: node test/monitor.test.js (임시 DB, 가짜 fetch — 네트워크·키 없음)
const assert = require('assert');
const os = require('os'), fs = require('fs'), path = require('path');
process.env.GEO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-o-'));
process.env.GEO_ENGINE_GAP_MS = '0'; process.env.GEO_ENGINE_RETRY_MS = '1';
['GEO_SOV_MOCK', 'OPENAI_API_KEY', 'PERPLEXITY_API_KEY'].forEach(k => delete process.env[k]);
const X = require('../lib/metrics');
const E = require('../lib/engines');
const db = require('../lib/db');
const { runMonitor, monitorStatus } = require('../lib/monitor');

// ── 브랜드 언급 판정 ──
const has = (t, a) => X.mentionIndex(X.visibleText(t), a) >= 0;
assert.ok(has('매체에이는 보도했다', '매체에이')); assert.ok(has('**매체에이**에 따르면', '매체에이')); assert.ok(has('매체에이(Media A)', 'media a'));
assert.ok(has('매체에이로 알려진', '매체에이'));
assert.ok(!has('매체에이로직스는 상장했다', '매체에이'), '다른 낱말의 앞부분은 언급이 아님');
assert.ok(!has('새매체에이가', '매체에이')); assert.ok(!has('the biology of', 'the bio'));
assert.ok(!has('승인됐다 ([media-a.example](https://media-a.example/매체에이))', '매체에이'), '링크 주소는 언급이 아님');
assert.ok(has('[매체에이](https://media-a.example/1) 보도', '매체에이'), '화면에 보이는 링크 글자는 언급');
assert.deepStrictEqual(X.parseBrandLine('매체에이, Media A, https://www.media-a.example/news', true), { name: '매체에이', aliases: ['매체에이', 'Media A'], domains: ['media-a.example'], own: true });

// ── 질문 유형 ──
assert.deepStrictEqual(['가상맙이란?', '바이오 전문지 추천해줘', '가상맙과 나다라정 비교', '가상맙 승인 적응증'].map(X.classifyIntent), ['define', 'recommend', 'compare', 'info']);

// ── 분모: 100회 검색, 40회 생성, 20회 언급 → 답변 기준 50%, 전체 검색 기준 20% ──
const config = { brands: [X.parseBrandLine('매체에이, media-a.example', true), X.parseBrandLine('매체비, media-b.example', false)] };
const now = new Date().toISOString();
const ob = (o) => ({ question: '가상맙이란?', engine: 'naver_briefing', channel: 'manual', status: 'answered', answer: '', citations: [], flags: {}, observedAt: now, ...o });
const rows = [
  ...Array.from({ length: 20 }, () => ob({ answer: '매체비에 이어 매체에이가 보도했다.' })),
  ...Array.from({ length: 20 }, () => ob({ answer: '매체비가 보도했다.' })),
  ...Array.from({ length: 60 }, () => ob({ status: 'no_answer' })),
  ...Array.from({ length: 5 }, () => ob({ status: 'error' })),
];
let m = X.buildMetrics(rows, config).overall;
assert.strictEqual(m.mention.rate, 50); assert.strictEqual(m.mention.searchRate, 20); assert.strictEqual(m.generationRate, 40);
assert.strictEqual(m.errors, 5, '오류는 분모에서 제외하고 건수만');
assert.strictEqual(m.sov.rate, 33.3, '20 / (20 + 40)'); assert.strictEqual(m.position.avg, 2);
// 인용만 기록한 수동 기록은 언급 분모에서 빠진다
m = X.buildMetrics([ob({ flags: { cited: true } }), ob({ answer: '매체에이 보도', flags: { cited: false } })], config).overall;
assert.strictEqual(m.mention.n, 1); assert.strictEqual(m.citation.rate, 50);
// 경쟁 매체가 없으면 점유율·순위를 내지 않는다, 이름이 없으면 노출률을 내지 않는다
const solo = X.buildMetrics([ob({ answer: '매체에이 보도' })], { brands: [config.brands[0]] });
assert.strictEqual(solo.overall.sov.rate, null); assert.strictEqual(solo.overall.position.avg, null);
const old = X.buildMetrics([ob({ channel: 'api', answer: '보도', citations: [{ url: 'https://www.media-a.example/1' }] })], { myDomains: ['media-a.example'], competitorDomains: [] });
assert.strictEqual(old.overall.mention.rate, null); assert.strictEqual(old.overall.citation.rate, 100, '이전 설정(도메인만)도 인용률은 계산');
console.log('✅ metrics OK');

// ── 엔진 응답 해석 ──
const openai = { status: 'completed', model: 'gpt-test', output: [
  { type: 'web_search_call', action: { type: 'search', queries: ['가상맙 승인', '가상맙 FDA'], sources: [{ url: 'https://media-a.example/1' }, { url: 'https://media-b.example/2' }] } },
  { type: 'message', content: [{ type: 'output_text', text: '매체에이는 승인을 보도했다.', annotations: [{ type: 'url_citation', url: 'https://media-a.example/1?utm_source=openai', title: '기사' }] }] },
] };
let r = E.parseOpenAI(openai);
assert.deepStrictEqual(r.citations, [{ url: 'https://media-a.example/1', title: '기사' }]); assert.strictEqual(r.sources.length, 2); assert.deepStrictEqual(r.queries, ['가상맙 승인', '가상맙 FDA']);
assert.throws(() => E.parseOpenAI({ status: 'completed', output: [] }), /비어/);
const pplx = { status: 'completed', model: 'p-test', output: [
  { type: 'search_results', queries: ['가상맙'], results: [{ id: 1, url: 'https://media-a.example/1', title: 'A' }, { id: 2, url: 'https://media-b.example/2', title: 'B' }] },
  { type: 'message', content: [{ type: 'output_text', text: '매체비가 전했다 [2].' }] },
] };
r = E.parsePerplexity(pplx);
assert.deepStrictEqual(r.citations.map(c => c.url), ['https://media-b.example/2'], '본문에 표시된 출처만 인용'); assert.strictEqual(r.sources.length, 2);
assert.strictEqual(E.cleanUrl('javascript:alert(1)'), '');
console.log('✅ engines OK');

// ── 수집 실행 ──
(async () => {
  const keys = { chatgpt: 'k1', perplexity: 'k2' };
  await assert.rejects(runMonitor(db, { keys }), { code: 'NO_CONFIG' });
  db.setConfig({ brands: config.brands });
  await assert.rejects(runMonitor(db, { keys }), { code: 'NO_KEYWORDS' });
  db.addKeyword('가상맙이란?'); db.addKeyword('가상맙 승인');
  await assert.rejects(runMonitor(db, {}), { code: 'NO_API_KEY' });

  let calls = [], hiccup = true;
  global.fetch = async (url, opt) => {
    calls.push({ url, body: JSON.parse(opt.body), auth: opt.headers.authorization });
    if (/openai/.test(url)) {
      if (hiccup) { hiccup = false; return new Response('busy', { status: 503 }); }   // 일시 오류는 다시 시도
      return Response.json(openai);
    }
    return Response.json(pplx);
  };
  const p = runMonitor(db, { keys, repeats: 2 });
  await assert.rejects(runMonitor(db, { keys }), { code: 'BUSY' }, '동시에 두 번 돌리지 않음');
  const out = await p;
  assert.strictEqual(out.ok, 8); assert.strictEqual(out.failed, 0); assert.strictEqual(monitorStatus().done, 8);
  assert.ok(calls.some(c => c.url === 'https://api.perplexity.ai/v1/agent' && c.auth === 'Bearer k2'));
  assert.ok(calls.some(c => c.url === 'https://api.openai.com/v1/responses' && c.body.tool_choice === 'required' && c.auth === 'Bearer k1'));
  const obs = db.listObservations({});
  assert.strictEqual(obs.length, 8); assert.strictEqual(obs.find(o => o.engine === 'chatgpt').answer, '매체에이는 승인을 보도했다.');
  const met = X.buildMetrics(obs, db.getConfig());
  assert.strictEqual(met.overall.mention.rate, 50); assert.strictEqual(met.byEngine.find(e => e.engine === 'chatgpt').citation.rate, 100); assert.strictEqual(met.byEngine.find(e => e.engine === 'perplexity').citation.rate, 0);
  const checks = db.listSovChecks({});
  assert.strictEqual(checks.filter(c => c.engine === 'api:chatgpt' && c.cited).length, 4); assert.ok(checks.find(c => c.engine === 'sonar').detail.compCited);

  // 키가 거부되면 그 엔진만 멈추고 다른 엔진은 계속, 거부된 건은 관측으로 남기지 않는다
  global.fetch = async (url) => (/openai/.test(url) ? new Response('no', { status: 401 }) : Response.json(pplx));
  const bad = await runMonitor(db, { keys });
  assert.strictEqual(bad.ok, 2); assert.strictEqual(bad.failed, 1); assert.strictEqual(bad.done, 4); assert.strictEqual(bad.errors[0].code, 'BAD_API_KEY');
  // 일반 오류는 오류 관측으로 남는다
  global.fetch = async () => new Response('bad request', { status: 400 });
  await runMonitor(db, { keys, engines: ['perplexity'] });
  assert.strictEqual(db.listObservations({}).filter(o => o.status === 'error').length, 2);

  // 모의 기록은 실측 목록에 섞이지 않는다
  db.saveObservation({ question: '가상맙이란?', engine: 'chatgpt', channel: 'api', status: 'answered', answer: '모의', mock: true });
  assert.ok(db.listObservations({}).every(o => !o.mock)); assert.strictEqual(db.listObservations({ mock: true }).length, 1);
  db.saveSovCheck({ keyword: '가상맙이란?', engine: 'mock (mock)', cited: true });
  assert.ok(db.listSovChecks({}).every(c => !/mock/.test(c.engine)), '이전 버전 모크 기록 제외');
  console.log(`✅ monitor OK (${db.driver})`);
})().catch(e => { console.error(e); process.exit(1); });
