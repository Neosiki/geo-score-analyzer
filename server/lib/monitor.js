'use strict';
/**
 * monitor.js — 등록 질문 × 엔진 × 반복 횟수만큼 답변을 받아 저장한다.
 * 엔진끼리는 동시에, 한 엔진 안에서는 차례대로 묻는다. 키·잔액 문제가 난 엔진은 그 회차에서 멈춘다.
 */
const { queryEngine, availableEngines, ENGINES } = require('./engines');
const { brandsOf, judge } = require('./metrics');

const STOP_CODES = new Set(['NO_API_KEY', 'BAD_API_KEY', 'NO_QUOTA']);
const GAP_MS = Number(process.env.GEO_ENGINE_GAP_MS || 400);
let state = { running: false };

/** 기존 인용 기록(sov_checks: 실험 보고서·엔진별 인용표가 사용)에도 같은 결과를 남긴다 */
function toSovCheck(engine, question, r, brands, at) {
  const j = judge({ status: 'answered', channel: 'api', answer: r.answer, citations: r.citations }, brands);
  const own = brands.find(b => b.own);
  const urlsOf = (b) => r.citations.map(c => c.url).filter(u => judge({ citations: [{ url: u }] }, [b]).citedBrands.length);
  const rivals = brands.filter(b => !b.own);
  const myUrls = own ? urlsOf(own) : [];
  // 'sonar'는 기존 기록의 Perplexity 표시값. 바꾸면 같은 질문이 두 엔진으로 나뉘므로 그대로 쓴다
  return {
    keyword: question, engine: engine === 'perplexity' ? 'sonar' : 'api:' + engine,
    cited: !!j.cited, domain: myUrls.length ? new URL(myUrls[0]).hostname.replace(/^www\./, '') : '',
    detail: {
      myUrls, rank: myUrls.length ? r.citations.findIndex(c => c.url === myUrls[0]) + 1 : 0,
      compCited: rivals.some(b => urlsOf(b).length), compUrls: rivals.flatMap(urlsOf),
      citations: r.citations.map(c => c.url), answer: r.answer.slice(0, 600),
    },
    checked_at: at,
  };
}

async function runMonitor(db, { engines, keys = {}, repeats = 1 } = {}) {
  if (state.running) { const e = new Error('이미 측정 중입니다. 끝난 뒤 다시 시도하세요.'); e.code = 'BUSY'; throw e; }
  const need = (cond, code, msg) => { if (!cond) { const e = new Error(msg); e.code = code; throw e; } };
  const brands = brandsOf(db.getConfig());
  const questions = db.listKeywords().map(k => k.keyword);
  const usable = availableEngines(keys);
  const list = (engines && engines.length ? engines : usable).filter(e => ENGINES[e]);
  need(brands.some(b => b.own), 'NO_CONFIG', '자사 매체가 설정되지 않았습니다. SoV 탭에서 먼저 설정하세요.');
  need(questions.length, 'NO_KEYWORDS', '등록된 질문이 없습니다.');
  need(list.some(e => usable.includes(e)), 'NO_API_KEY', '사용할 API 키가 없습니다. OpenAI 또는 Perplexity 키를 입력하세요. (키 발급 전 체험: GEO_SOV_MOCK=1)');
  const times = Math.min(Math.max(Math.floor(Number(repeats)) || 1, 1), 5);

  const run = list.filter(e => usable.includes(e));
  state = { running: true, startedAt: new Date().toISOString(), engines: run, total: questions.length * run.length * times, done: 0, ok: 0, failed: 0, errors: [] };
  const results = [];
  try {
    await Promise.all(run.map(async engine => {
      const jobs = [];
      for (let round = 0; round < times; round++) questions.forEach(q => jobs.push([q, round]));
      for (const [question, round] of jobs) {
        const at = new Date().toISOString();
        try {
          const r = await queryEngine(engine, question, { keys, brands, round });
          db.saveObservation({ question, engine, channel: 'api', model: r.model, status: 'answered', answer: r.answer, citations: r.citations, sources: r.sources, queries: r.queries, mock: !!r.mock, observedAt: at });
          const check = toSovCheck(engine, question, r, brands, at);
          if (!r.mock) db.saveSovCheck(check);   // 모의 답변이 실험 보고서·엔진별 인용표에 섞이지 않게 한다
          results.push({ engine, ...check });
          state.ok++;
        } catch (e) {
          state.failed++;
          state.errors.push({ engine, question, code: e.code || 'ERROR', error: e.message });
          if (STOP_CODES.has(e.code)) { state.done += jobs.length - jobs.findIndex(j => j[0] === question && j[1] === round); return; }
          db.saveObservation({ question, engine, channel: 'api', model: '', status: 'error', answer: '', citations: [], sources: [], queries: [], flags: { error: e.message.slice(0, 300) }, mock: false, observedAt: at });
        }
        state.done++;
        await new Promise(r => setTimeout(r, GAP_MS));
      }
    }));
  } finally {
    state = { ...state, running: false, finishedAt: new Date().toISOString() };
  }
  return { ...state, results };
}

module.exports = { runMonitor, monitorStatus: () => state };
