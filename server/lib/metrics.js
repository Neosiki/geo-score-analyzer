'use strict';
/**
 * metrics.js — AI 답변 지표 (노출률·점유율·평균 순위·인용률)
 *
 * 저장된 답변 원문에서 읽을 때마다 계산한다. 브랜드 별칭을 고치면 지난 기록에도 바로 반영된다.
 *
 * 분모 원칙
 *  - 답변 기준 = 생성된 답변만, 전체 검색 기준 = 생성된 답변 + 미생성(AI 브리핑이 안 뜬 검색)
 *  - 수집 오류는 어느 분모에도 넣지 않고 건수만 따로 센다
 *  - 언급 여부를 모르는 수동 기록(인용만 기록)은 언급 지표의 분모에서 뺀다
 */

const LOW_SAMPLE = 30;
const pct = (a, b) => (b ? Math.round(a / b * 1000) / 10 : null);

// ── 브랜드 ─────────────────────────────────────────────────────
const normDomain = (d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
const looksDomain = (s) => /^(https?:\/\/)?[^\s/]+\.[a-z]{2,}(\/\S*)?$/i.test(s);

/** "이름, 별칭, 도메인" 한 줄 → 브랜드. 점이 든 주소 꼴은 도메인, 나머지는 이름·별칭 */
function parseBrandLine(line, own) {
  const parts = String(line || '').split(',').map(x => x.trim()).filter(Boolean);
  const domains = [...new Set(parts.filter(looksDomain).map(normDomain))];
  const aliases = [...new Set(parts.filter(p => !looksDomain(p)))];
  if (!parts.length) return null;
  return { name: aliases[0] || domains[0], aliases, domains, own: !!own };
}

/** 설정 → 브랜드 목록. 이전 버전 설정(도메인만 있음)도 받아 준다. 자사는 항상 하나로 합친다 */
function brandsOf(config = {}) {
  const saved = config.brands || [];
  const own = { name: '', aliases: [], domains: [], own: true };
  saved.filter(b => b.own).forEach(b => { own.aliases.push(...b.aliases); own.domains.push(...b.domains); });
  const others = saved.filter(b => !b.own).map(b => ({ ...b, own: false }));
  if (!saved.length) {
    own.domains.push(...(config.myDomains || []));
    (config.competitorDomains || []).forEach(d => others.push({ name: d, aliases: [], domains: [d], own: false }));
  }
  own.name = own.aliases[0] || own.domains[0] || '';
  return own.name ? [own, ...others] : others;
}

// ── 언급 찾기 ───────────────────────────────────────────────────
// 이름 뒤에 조사만 붙은 경우는 언급, 다른 낱말로 이어지면(매체에이 → 매체에이로직스) 언급이 아니다
const JOSA = '(?:이라고|라고|이라는|라는|이라며|라며|에서는|에서도|에서|에게|에는|에도|에|으로는|으로|로는|로|은|는|이나|나|이며|며|이고|고|이|가|을|를|의|와의|과의|와|과|도|만|부터|까지|보다|처럼|측은|측이|측|입니다|이다|다|인|뿐)?';
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function mentionIndex(text, alias) {
  const body = escRe(alias.trim()).replace(/\s+/g, '\\s*');
  if (!body) return -1;
  const re = new RegExp(`(?<![0-9A-Za-z가-힣])${body}${JOSA}(?![0-9A-Za-z가-힣])`, 'i');
  return text.search(re);
}

/** 화면에 보이는 글만 남긴다. 링크 주소와 "(매체.com)" 같은 출처 표시는 언급으로 치지 않는다 */
function visibleText(answer) {
  return String(answer || '')
    .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)/g, (_, label) => (looksDomain(label.trim()) ? ' ' : label))
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_`#]+/g, '');
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } };
const onDomain = (host, domains) => domains.some(d => { const x = normDomain(d); return x && (host === x || host.endsWith('.' + x)); });

/** 관측 1건 판정. null = 알 수 없음 */
function judge(obs, brands) {
  const own = brands.find(b => b.own);
  const flags = obs.flags || {};
  const text = visibleText(obs.answer);
  const order = text.trim()
    ? brands.map(b => ({ name: b.name, own: !!b.own, at: Math.min(...b.aliases.map(a => mentionIndex(text, a)).filter(i => i >= 0), Infinity) }))
      .filter(x => x.at < Infinity).sort((a, b) => a.at - b.at).map((x, i) => ({ name: x.name, own: x.own, rank: i + 1 }))
    : null;
  const hosts = (obs.citations || []).map(c => hostOf(c.url));
  const citedBrands = brands.filter(b => hosts.some(h => onDomain(h, b.domains))).map(b => b.name);
  const mine = order && order.find(x => x.own);
  return {
    order,
    mentioned: order ? (own && own.aliases.length ? !!mine : null) : (flags.mentioned ?? null),
    rank: mine ? mine.rank : null,
    cited: (own && citedBrands.includes(own.name)) || flags.cited === true ? true
      : (obs.channel === 'manual' ? (flags.cited ?? null) : (own && own.domains.length ? false : null)),
    citedBrands,
  };
}

function summarize(rows, hasRivals) {
  const answered = rows.filter(r => r.obs.status === 'answered');
  const noAnswer = rows.filter(r => r.obs.status === 'no_answer').length;
  const known = answered.filter(r => r.j.mentioned !== null);
  const hit = known.filter(r => r.j.mentioned).length;
  const ordered = answered.filter(r => r.j.order);
  const ownN = ordered.filter(r => r.j.order.some(x => x.own)).length;
  const allN = ordered.reduce((s, r) => s + r.j.order.length, 0);
  const ranks = ordered.filter(r => r.j.rank).map(r => r.j.rank);
  const citeKnown = answered.filter(r => r.j.cited !== null);
  const cited = citeKnown.filter(r => r.j.cited).length;
  return {
    answered: answered.length, noAnswer, errors: rows.filter(r => r.obs.status === 'error').length,
    generationRate: pct(answered.length, answered.length + noAnswer),
    mention: { hit, n: known.length, rate: pct(hit, known.length), searchN: known.length + noAnswer, searchRate: known.length ? pct(hit, known.length + noAnswer) : null },
    sov: { own: ownN, total: allN, rate: hasRivals ? pct(ownN, allN) : null },
    position: { avg: hasRivals && ranks.length ? Math.round(ranks.reduce((a, b) => a + b, 0) / ranks.length * 10) / 10 : null, n: ranks.length },
    citation: { hit: cited, n: citeKnown.length, rate: pct(cited, citeKnown.length) },
    lowSample: answered.length < LOW_SAMPLE,
    lastAt: rows.reduce((m, r) => (r.obs.observedAt > m ? r.obs.observedAt : m), ''),
  };
}

// ── 질문 유형 ───────────────────────────────────────────────────
const INTENTS = { compare: '비교형', recommend: '추천형', define: '정의형', info: '정보형' };
function classifyIntent(q) {
  const s = String(q || '').trim();
  if (/비교|차이|\bvs\b|대비/i.test(s)) return 'compare';
  if (/추천|순위|좋은|잘하는|믿을\s*만한|어디가|어느|\b(best|top)\b/i.test(s)) return 'recommend';
  if (/이란|란\s*\??$|무엇|뭐야|뭔가요|뭐예요|뜻|의미|정의|\bwhat is\b/i.test(s)) return 'define';
  return 'info';
}

const seoulDay = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
function groupBy(rows, keyOf) {
  const m = new Map();
  rows.forEach(r => { const k = keyOf(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); });
  return [...m.entries()];
}

function buildMetrics(observations, config, { engineLabel = (e) => e } = {}) {
  const brands = brandsOf(config);
  const own = brands.find(b => b.own);
  const hasRivals = brands.some(b => !b.own && b.aliases.length) && !!(own && own.aliases.length);
  const rows = observations.map(obs => ({ obs, j: judge(obs, brands) }));
  const sum = (list) => summarize(list, hasRivals);
  const ordered = rows.filter(r => r.obs.status === 'answered' && r.j.order);
  const totalMentions = ordered.reduce((s, r) => s + r.j.order.length, 0);
  const needs = [];
  if (!own || !own.aliases.length) needs.push('자사 매체 이름');
  if (!own || !own.domains.length) needs.push('자사 도메인');
  if (!brands.some(b => !b.own && b.aliases.length)) needs.push('경쟁 매체 이름(점유율·평균 순위에 필요)');
  return {
    needs,
    overall: sum(rows),
    byEngine: groupBy(rows, r => r.obs.engine + '|' + r.obs.channel).map(([k, list]) => {
      const [engine, channel] = k.split('|');
      return { engine, channel, label: engineLabel(engine), ...sum(list) };
    }).sort((a, b) => b.answered - a.answered),
    byIntent: groupBy(rows, r => classifyIntent(r.obs.question)).map(([k, list]) => ({ intent: k, label: INTENTS[k], ...sum(list) })),
    byDay: groupBy(rows, r => seoulDay(r.obs.observedAt)).map(([day, list]) => ({ day, ...sum(list) })).sort((a, b) => a.day.localeCompare(b.day)),
    byQuestion: groupBy(rows, r => r.obs.question).map(([question, list]) => ({ question, intent: INTENTS[classifyIntent(question)], ...sum(list) })),
    brands: brands.map(b => {
      const n = ordered.filter(r => r.j.order.some(x => x.name === b.name && x.own === !!b.own)).length;
      return { name: b.name, own: !!b.own, mentions: n, share: pct(n, totalMentions), cited: rows.filter(r => r.obs.status === 'answered' && r.j.citedBrands.includes(b.name)).length };
    }).sort((a, b) => b.mentions - a.mentions || b.cited - a.cited),
  };
}

module.exports = { parseBrandLine, brandsOf, mentionIndex, visibleText, judge, classifyIntent, INTENTS, buildMetrics, seoulDay, hostOf, onDomain, LOW_SAMPLE };
