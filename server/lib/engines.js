'use strict';
/**
 * engines.js — AI 엔진 수집기 (공식 API만)
 *
 * 엔진마다 응답 형식이 달라도 아래 한 가지 모양으로 돌려준다.
 *   { answer, citations:[{url,title}], sources:[{url,title}], queries:[], model, mock }
 *   citations = 답변이 실제로 인용한 출처, sources = 검색하며 참고한 출처 전체, queries = AI가 실행한 확장 검색어
 *
 * 넣지 않은 엔진
 *  - Gemini: API 추가 약관이 구글 검색 연동 결과의 저장·분석·모니터링을 금지 → 수동 기록만
 *  - 네이버·구글 AI 개요: 공식 API 없음 → 수동 기록 (자동 수집은 별도 검토)
 *
 * API 답변은 소비자용 앱 화면의 답변과 다를 수 있다. 지표에서는 수집 경로(api/manual)를 항상 구분한다.
 */

const TIMEOUT_MS = Number(process.env.GEO_ENGINE_TIMEOUT_MS || 180000);
const RETRY_DELAY_MS = Number(process.env.GEO_ENGINE_RETRY_MS || 2000);
const MOCK = process.env.GEO_SOV_MOCK === '1';

function fail(message, code) { const e = new Error(message); e.code = code; return e; }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 엔진이 붙이는 추적 파라미터를 떼어 같은 기사를 같은 URL로 센다
function cleanUrl(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return '';
    [...x.searchParams.keys()].filter(k => /^utm_/i.test(k)).forEach(k => x.searchParams.delete(k));
    return x.toString();
  } catch (_) { return ''; }
}
function uniqLinks(list) {
  const seen = new Map();
  (list || []).forEach(s => {
    const url = cleanUrl(s && s.url);
    if (url && !seen.has(url)) seen.set(url, { url, title: String((s && s.title) || '').slice(0, 300) });
  });
  return [...seen.values()];
}

async function postJSON(label, url, headers, body) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw fail(`${label} 연결 실패: ${e.name === 'TimeoutError' ? '응답 시간 초과' : e.message}`, 'NETWORK');
    }
    if (res.ok) return res.json();
    const text = (await res.text().catch(() => '')).slice(0, 300);
    if (res.status === 401 || res.status === 403) throw fail(`${label} API 키가 거부됐습니다 (${res.status}): ${text}`, 'BAD_API_KEY');
    const quota = /insufficient_quota|credit_balance/i.test(text);
    if (!quota && (res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(RETRY_DELAY_MS * 2 ** attempt); continue; }
    throw fail(`${label} API 오류 (${res.status}): ${text}`, quota ? 'NO_QUOTA' : 'API_ERROR');
  }
}

const messageParts = (data) => (data.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []);
const annotated = (parts) => parts.flatMap(p => p.annotations || []).filter(a => a && a.url);

// ── ChatGPT: OpenAI Responses API + 웹 검색 ─────────────────────
function parseOpenAI(data) {
  const parts = messageParts(data);
  const answer = parts.filter(p => p.type === 'output_text').map(p => p.text || '').join('\n').trim();
  if (data.status === 'incomplete') throw fail('ChatGPT 답변이 중간에 끊겼습니다.', 'INCOMPLETE');
  if (!answer) throw fail('ChatGPT 답변이 비어 있습니다.', 'EMPTY');
  const calls = (data.output || []).filter(o => o.type === 'web_search_call' && o.action);
  return {
    answer,
    citations: uniqLinks(annotated(parts)),
    sources: uniqLinks(calls.flatMap(c => c.action.sources || [])),
    queries: [...new Set(calls.flatMap(c => c.action.queries || (c.action.query ? [c.action.query] : [])))],
    model: data.model || '',
  };
}
async function queryChatGPT(question, key) {
  const data = await postJSON('ChatGPT', 'https://api.openai.com/v1/responses', { authorization: `Bearer ${key}` }, {
    model: process.env.OPENAI_SOV_MODEL || 'gpt-6.2-sol',
    input: question,
    tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'KR', timezone: 'Asia/Seoul' } }],
    tool_choice: 'required',
    include: ['web_search_call.action.sources'],
    store: false,
  });
  return parseOpenAI(data);
}

// ── Perplexity: Agent API (Sonar Chat Completions는 2026-09-27 지원 종료) ──
function parsePerplexity(data) {
  const parts = messageParts(data);
  const answer = (parts.filter(p => p.type === 'output_text').map(p => p.text || '').join('\n') || data.output_text || '').trim();
  if (data.status === 'failed' || data.status === 'incomplete') throw fail('Perplexity 답변이 완료되지 않았습니다.', 'INCOMPLETE');
  if (!answer) throw fail('Perplexity 답변이 비어 있습니다.', 'EMPTY');
  const found = (data.output || []).filter(o => o.type === 'search_results');
  const results = found.flatMap(o => o.results || []);
  // 인용 = 주석 → 본문의 [1]·[web:1] 표시 → (둘 다 없으면) 검색 결과 전체
  let cited = annotated(parts);
  if (!cited.length) {
    const ids = [...answer.matchAll(/\[(?:web:)?(\d+)\]/g)].map(m => m[1]);
    cited = ids.map(id => results.find(r => String(r.id).replace(/^web:/, '') === id)).filter(Boolean);
  }
  return {
    answer,
    citations: uniqLinks(cited.length ? cited : results),
    sources: uniqLinks(results),
    queries: [...new Set(found.flatMap(o => o.queries || []))],
    model: data.model || '',
  };
}
async function queryPerplexity(question, key) {
  const data = await postJSON('Perplexity', 'https://api.perplexity.ai/v1/agent', { authorization: `Bearer ${key}` }, {
    effort: process.env.PERPLEXITY_EFFORT || 'fast',
    input: question,
    tools: [{ type: 'web_search', user_location: { country: 'KR' } }],
  });
  return parsePerplexity(data);
}

const ENGINES = {
  chatgpt: { label: 'ChatGPT', env: 'OPENAI_API_KEY', header: 'x-openai-key', query: queryChatGPT },
  perplexity: { label: 'Perplexity', env: 'PERPLEXITY_API_KEY', header: 'x-perplexity-key', query: queryPerplexity },
};

// 키 발급 전 체험용: 질문·엔진·회차로 정해지는 가짜 답변 (실측 지표에는 섞이지 않는다)
function mockAnswer(engine, question, brands, round = 0) {
  const h = [...(engine + question + round)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const picked = brands.filter((_, i) => (h >> (i * 3)) % 3 !== 0);
  if (h % 2) picked.reverse();
  const links = brands.filter((b, i) => b.domains[0] && (h >> (i * 2 + 1)) % 2 === 0).map(b => ({ url: `https://${b.domains[0]}/news/${h % 1000}`, title: b.name }));
  links.push({ url: `https://ko.wikipedia.org/wiki/mock${h % 99}`, title: '모의 출처' });
  const names = picked.map(b => b.aliases[0]).filter(Boolean);
  return {
    answer: `[모의 답변] "${question}"에 대한 요약입니다. ${names.length ? names.map(n => `${n} 보도를 참고할 수 있습니다.`).join(' ') : '관련 매체 언급이 없습니다.'}`,
    citations: links, sources: links, queries: [question], model: 'mock', mock: true,
  };
}

function resolveKey(engine, keys = {}) { return keys[engine] || process.env[ENGINES[engine].env] || ''; }
function availableEngines(keys = {}) { return Object.keys(ENGINES).filter(e => MOCK || resolveKey(e, keys)); }

async function queryEngine(engine, question, { keys = {}, brands = [], round = 0 } = {}) {
  if (!ENGINES[engine]) throw fail(`지원하지 않는 엔진입니다: ${engine}`, 'BAD_ENGINE');
  if (MOCK) return mockAnswer(engine, question, brands, round);
  const key = resolveKey(engine, keys);
  if (!key) throw fail(`${ENGINES[engine].label} API 키가 없습니다. SoV 탭에서 입력하거나 ${ENGINES[engine].env} 환경변수를 설정하세요. (키 발급 전 체험: GEO_SOV_MOCK=1)`, 'NO_API_KEY');
  return ENGINES[engine].query(question, key);
}

module.exports = { ENGINES, MOCK, queryEngine, availableEngines, parseOpenAI, parsePerplexity, cleanUrl };
