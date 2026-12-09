// 식약처 허가 상세 등의 칸 이름과 크기만 보는 시험 호출.
//
// 쓰는 곳: .github/workflows/mfds-probe.yml (손으로만 돈다). 열쇠는 환경 변수로만 받는다.
//   MFDS_API_KEY       식약처(공공데이터포털) 인증키
//   MFDS_RELAY_URL     중계 주소(https 로 시작). 예 https://medikr.pages.dev/api/mfds-relay
//   MFDS_RELAY_SECRET  중계 비밀 값(x-relay-secret 머리글)
//
// 열쇠를 남기지 않는 규칙
//   1. 요청 주소는 호출 함수 안에서만 만들고 밖으로 돌려주지 않는다. 주소, 쿼리, 요청 머리글은 찍지 않는다.
//   2. 모든 출력은 scrub 을 거친다. 예외는 이름과 코드만 찍는다.
//   3. 응답 본문에 열쇠 꼴이 있으면 그 호출은 keyEcho 한 줄만 남기고 칸 윤곽을 만들지 않으며 남은 호출을 멈춘다.
//   4. 결과 파일을 쓰기 직전에 글 전체에서 열쇠 꼴을 다시 찾는다. 있으면 아무것도 쓰지 않고 종료 코드 3.
//
// 종료 코드: 0 결과를 썼다(멈춤 판정이 있어도 0, 판정은 결과 안에 있다), 3 결과에 열쇠 꼴이 있어 쓰지 않음,
//           4 설정이 잘못됐거나 잡히지 않은 예외.
//
// 열쇠 없이 도는 지역 모드: node scripts/mfds-probe.mjs --doc-text <XML 파일>  (글 해시만 찍는다)

import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScrubber, addMaskLines, MIN_SECRET_LEN } from './lib/scrub.mjs';
import { inspectDoc, docText, sha16 } from './lib/doc-text.mjs';

export const CALL_CAP = 32;
export const CALL_TIMEOUT_MS = 120000;
export const PAUSE_MS = 1000;
export const RETRY_WAIT_MS = 5000;
export const DEFAULT_MAX_MS = 11 * 60 * 1000;
const TOTAL_RANGE = [34142, 51212];

const SVC_07 = 'DrugPrdtPrmsnInfoService07';
const SVC_08 = 'DrugPrdtPrmsnInfoService08';
const SVC_DUR = 'DURPrdlstInfoService03';
const OP_DTL = 'getDrugPrdtPrmsnDtlInq08';
const OP_MCPN = 'getDrugPrdtMcpnDtlInq08';
const OP_LIST08 = 'getDrugPrdtPrmsnInq08';

// 결과에 남겨도 되는 조건 이름(품목코드와 날짜는 공개 값)
const PARAM_WHITELIST = new Set(['type', 'pageNo', 'numOfRows', 'item_seq', 'Item_seq', 'itemSeq', 'start_change_date', 'end_change_date']);

const DATE_FORMATS = [
  ['YYYYMMDD', /^\d{8}$/],
  ['YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/],
  ['YYYY.MM.DD', /^\d{4}\.\d{2}\.\d{2}$/],
  ['YYYY/MM/DD', /^\d{4}\/\d{2}\/\d{2}$/],
  ['YYYYMMDDhhmmss', /^\d{14}$/],
  ['YYYY-MM-DD hh:mm:ss', /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/],
];

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function numStats(arr) {
  if (arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  const median = s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
  return { min: s[0], median, max: s[s.length - 1] };
}

function topCounts(map, n = 40) {
  return Object.fromEntries(
    Object.entries(map)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, n),
  );
}

function mergeInto(into, from) {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] || 0) + v;
}

function kstDate(nowMs, offsetDays) {
  const d = new Date(nowMs + 9 * 3600 * 1000 + offsetDays * 86400 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getUTCFullYear()) + p(d.getUTCMonth() + 1) + p(d.getUTCDate());
}

function dateDigits(v) {
  return String(v).replace(/\D/g, '').slice(0, 8);
}

function isEmptyValue(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (isObj(v)) return Object.keys(v).length === 0;
  return false;
}

function kindOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// ---------------------------------------------------------------------------
// 응답 해석
// ---------------------------------------------------------------------------

function xmlTag(text, name) {
  const m = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>').exec(text);
  return m ? m[1].trim() : null;
}

// JSON 이든 XML 이든 같은 꼴로 만든다. 열쇠나 주소는 다루지 않는다.
export function parseResponse(text) {
  const t = text.trim();
  const out = { kind: 'empty', header: null, gateway: null, totalCount: null, items: [], hasBody: false };
  if (t === '') return out;
  if (t[0] === '{' || t[0] === '[') {
    let data;
    try {
      data = JSON.parse(t);
    } catch {
      out.kind = 'text';
      return out;
    }
    out.kind = 'json';
    const gw = data && data.OpenAPI_ServiceResponse && data.OpenAPI_ServiceResponse.cmmMsgHeader;
    if (gw) {
      out.gateway = { code: String(gw.returnReasonCode ?? ''), errMsg: String(gw.errMsg ?? '') };
      return out;
    }
    const root = data && isObj(data.response) ? data.response : data;
    const header = root && root.header;
    if (isObj(header)) out.header = { resultCode: String(header.resultCode ?? ''), resultMsg: String(header.resultMsg ?? '') };
    const body = root && root.body;
    if (isObj(body)) {
      out.hasBody = true;
      const tc = Number(body.totalCount);
      out.totalCount = Number.isFinite(tc) ? tc : null;
      let items = body.items;
      if (isObj(items) && 'item' in items) items = items.item;
      if (isObj(items)) items = [items];
      if (Array.isArray(items)) {
        out.items = items.map((it) => (isObj(it) && Object.keys(it).length === 1 && isObj(it.item) ? it.item : it));
      }
    }
    return out;
  }
  if (t[0] === '<') {
    out.kind = 'xml';
    const gwCode = xmlTag(t, 'returnReasonCode');
    if (gwCode !== null || t.includes('<OpenAPI_ServiceResponse')) {
      out.gateway = { code: gwCode ?? '', errMsg: xmlTag(t, 'errMsg') ?? '' };
      return out;
    }
    const rc = xmlTag(t, 'resultCode');
    if (rc !== null) out.header = { resultCode: rc, resultMsg: xmlTag(t, 'resultMsg') ?? '' };
    const tc = Number(xmlTag(t, 'totalCount'));
    out.totalCount = Number.isFinite(tc) && xmlTag(t, 'totalCount') !== null ? tc : null;
    out.hasBody = t.includes('<body');
    for (const im of t.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const item = {};
      for (const f of im[1].matchAll(/<([A-Za-z0-9_]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>|<([A-Za-z0-9_]+)\s*\/>/g)) {
        if (f[1]) item[f[1]] = f[2];
        else item[f[3]] = '';
      }
      out.items.push(item);
    }
    return out;
  }
  out.kind = 'text';
  return out;
}

// ---------------------------------------------------------------------------
// 칸 윤곽
// ---------------------------------------------------------------------------

function dateShape(values) {
  const nonEmpty = values.filter((v) => typeof v === 'string' && v.trim() !== '');
  if (nonEmpty.length === 0 || nonEmpty.length !== values.filter((v) => !isEmptyValue(v)).length) return null;
  for (const [name, re] of DATE_FORMATS) {
    if (nonEmpty.every((v) => re.test(v))) {
      const s = [...nonEmpty].sort();
      return { format: name, min: s[0], max: s[s.length - 1] };
    }
  }
  return null;
}

function newDocAgg() {
  return {
    count: 0,
    forms: {},
    docTypes: {},
    bytes: [],
    textChars: [],
    paragraphTagNames: {},
    paragraphMarginLeft: {},
    htmlTags: {},
    htmlAttrs: {},
    styleProps: {},
    styleSpecial: {},
    charRefs: {},
    dashChars: {},
    unknownEntities: {},
    img: 0,
    titledSections: 0,
    titledArticles: 0,
    paragraphs: 0,
    nonCdataBodies: 0,
    grammarMismatch: 0,
  };
}

function addDoc(agg, ins, bytes) {
  agg.count += 1;
  agg.forms[ins.form] = (agg.forms[ins.form] || 0) + 1;
  if (ins.docType !== null) agg.docTypes[ins.docType] = (agg.docTypes[ins.docType] || 0) + 1;
  agg.bytes.push(bytes);
  agg.textChars.push(ins.textChars);
  const s = ins.stats;
  for (const k of ['paragraphTagNames', 'paragraphMarginLeft', 'htmlTags', 'htmlAttrs', 'styleProps', 'styleSpecial', 'charRefs', 'dashChars', 'unknownEntities']) {
    mergeInto(agg[k], s[k]);
  }
  for (const k of ['img', 'titledSections', 'titledArticles', 'paragraphs', 'nonCdataBodies']) agg[k] += s[k];
  if (ins.grammarMismatch) agg.grammarMismatch += 1;
}

function finishDocAgg(a) {
  return {
    count: a.count,
    forms: a.forms,
    docTypes: a.docTypes,
    bytes: numStats(a.bytes),
    textChars: numStats(a.textChars),
    paragraphTagNames: topCounts(a.paragraphTagNames),
    paragraphMarginLeft: topCounts(a.paragraphMarginLeft),
    htmlTags: topCounts(a.htmlTags),
    htmlAttrs: topCounts(a.htmlAttrs),
    styleProps: topCounts(a.styleProps),
    styleSpecial: topCounts(a.styleSpecial),
    charRefs: topCounts(a.charRefs),
    dashChars: a.dashChars,
    unknownEntities: topCounts(a.unknownEntities),
    img: a.img,
    titledSections: a.titledSections,
    titledArticles: a.titledArticles,
    paragraphs: a.paragraphs,
    nonCdataBodies: a.nonCdataBodies,
    grammarMismatch: a.grammarMismatch,
  };
}

function valueBytes(v) {
  return Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
}

// items 의 칸마다 윤곽을 만든다. 돌려주는 docCells 는 P1 추가 셈에 쓴다.
export function profileItems(items, { valueCounts }) {
  const names = new Set();
  for (const it of items) if (isObj(it)) for (const k of Object.keys(it)) names.add(k);
  const fields = {};
  const docCells = items.map(() => new Map());
  for (const name of [...names].sort()) {
    const vals = items.map((it) => (isObj(it) ? it[name] : undefined));
    const kinds = new Set();
    let missing = 0;
    const nonEmptyVals = [];
    const lens = [];
    const subKeys = new Set();
    const arrayKinds = new Set();
    vals.forEach((v) => {
      if (v === undefined) {
        missing += 1;
        return;
      }
      kinds.add(kindOf(v));
      if (isEmptyValue(v)) return;
      nonEmptyVals.push(v);
      if (typeof v === 'string') lens.push([...v].length);
      if (isObj(v)) Object.keys(v).forEach((k) => subKeys.size < 30 && subKeys.add(k));
      if (Array.isArray(v)) v.forEach((e) => arrayKinds.add(kindOf(e)));
    });
    const f = { kinds: [...kinds].sort(), nonEmpty: nonEmptyVals.length, missing };
    const ls = numStats(lens);
    if (ls) f.length = ls;
    if (subKeys.size) f.subKeys = [...subKeys].sort();
    if (arrayKinds.size) f.arrayKinds = [...arrayKinds].sort();

    // 문서 꼴 판정
    const agg = newDocAgg();
    vals.forEach((v, i) => {
      if (isEmptyValue(v)) return;
      let ins = null;
      if (typeof v === 'string') ins = inspectDoc(v);
      else if (v !== null && typeof v === 'object' && /PARAGRAPH|ARTICLE|SECTION|<DOC/.test(JSON.stringify(v).slice(0, 20000))) ins = inspectDoc(v);
      if (ins) {
        addDoc(agg, ins, valueBytes(v));
        docCells[i].set(name, ins);
      }
    });
    if (agg.count > 0) {
      f.isDoc = true;
      f.doc = finishDocAgg(agg);
      fields[name] = f;
      continue;
    }

    const scalars = nonEmptyVals.filter((v) => ['string', 'number', 'boolean'].includes(typeof v));
    const distinct = new Set(scalars.map((v) => String(v)));
    f.distinct = distinct.size;
    const ds = dateShape(nonEmptyVals);
    if (ds) f.date = ds;
    else if (valueCounts && scalars.length === nonEmptyVals.length && distinct.size > 0 && distinct.size <= 12 && [...distinct].every((s) => [...s].length <= 30)) {
      const counts = {};
      for (const v of scalars) counts[String(v)] = (counts[String(v)] || 0) + 1;
      f.values = topCounts(counts, 12);
    }
    fields[name] = f;
  }
  return { fields, docCells };
}

function findField(fields, re) {
  return Object.keys(fields).find((n) => re.test(n)) ?? null;
}

function orderOf(list) {
  if (list.length < 2) return 'none';
  let asc = true;
  let desc = true;
  for (let i = 1; i < list.length; i++) {
    if (list[i] < list[i - 1]) asc = false;
    if (list[i] > list[i - 1]) desc = false;
  }
  if (asc && desc) return 'same';
  return asc ? 'asc' : desc ? 'desc' : 'none';
}

// P1 에서만 더하는 숫자
function p1Extras(items, prof) {
  const { fields, docCells } = prof;
  const docFieldNames = Object.keys(fields).filter((n) => fields[n].isDoc);
  const ex = { docFields: docFieldNames };
  ex.docFilledItems = docCells.filter((m) => m.size > 0).length;
  const perField = {};
  for (const n of docFieldNames) perField[n] = fields[n].nonEmpty;
  ex.docFilledPerField = perField;

  // 갈래별(값이 12개 이하인 칸) 문서 칸이 찬 품목 수
  const byClass = {};
  const lowCard = Object.keys(fields).filter((n) => fields[n].values).slice(0, 20);
  for (const cf of lowCard) {
    const table = {};
    items.forEach((it, i) => {
      const v = isObj(it) ? it[cf] : undefined;
      if (isEmptyValue(v) || typeof v === 'object') return;
      const key = String(v);
      table[key] = table[key] || { items: 0 };
      table[key].items += 1;
      for (const d of docCells[i].keys()) table[key][d] = (table[key][d] || 0) + 1;
    });
    byClass[cf] = table;
  }
  ex.docFilledByClass = byClass;

  // 세 문서를 이은 글이 같은 품목 무리
  const groups = {};
  items.forEach((it, i) => {
    if (docCells[i].size === 0) return;
    const joined = [...docCells[i].keys()]
      .sort()
      .map((n) => docCells[i].get(n).text)
      .join('\n@@\n');
    const h = sha16(joined);
    groups[h] = (groups[h] || 0) + 1;
  });
  const sizes = Object.values(groups);
  ex.docTextGroups = { groups: sizes.length, largest: sizes.length ? Math.max(...sizes) : 0 };

  // 사이트 안 중복과 기본 정렬
  const seqName = findField(fields, /^item_?seq$/i);
  if (seqName) {
    const seqs = items.map((it) => (isObj(it) ? String(it[seqName] ?? '') : '')).filter(Boolean);
    ex.itemSeq = {
      field: seqName,
      duplicates: seqs.length - new Set(seqs).size,
      order: orderOf(seqs.map(Number)),
      first: seqs[0] ?? null,
      last: seqs[seqs.length - 1] ?? null,
      min: seqs.length ? seqs.reduce((a, b) => (Number(b) < Number(a) ? b : a)) : null,
      max: seqs.length ? seqs.reduce((a, b) => (Number(b) > Number(a) ? b : a)) : null,
    };
  }
  const permitName = findField(fields, /permit.*date|date.*permit|prmsn.*(dt|date)/i);
  if (permitName && fields[permitName].date) {
    const ds = items.map((it) => (isObj(it) ? String(it[permitName] ?? '') : '')).filter(Boolean);
    ex.permitDate = { field: permitName, format: fields[permitName].date.format, min: fields[permitName].date.min, max: fields[permitName].date.max, order: orderOf(ds) };
  }

  // 취소 칸
  const cancel = {};
  for (const n of Object.keys(fields)) {
    if (/cancel/i.test(n) && !fields[n].isDoc) {
      cancel[n] = { nonEmpty: fields[n].nonEmpty, values: fields[n].values ?? null, date: fields[n].date ?? null };
    }
  }
  ex.cancelFields = cancel;
  return ex;
}

// 변경일 창 안에 드는지(날짜 꼴 칸마다)
function windowCheck(fields, start, end) {
  const out = {};
  for (const [n, f] of Object.entries(fields)) {
    if (!f.date) continue;
    const lo = dateDigits(f.date.min);
    const hi = dateDigits(f.date.max);
    out[n] = { min: f.date.min, max: f.date.max, inside: lo >= start && hi <= end };
  }
  return out;
}

// ---------------------------------------------------------------------------
// 호출
// ---------------------------------------------------------------------------

function failureClass(entry) {
  if (entry.outcome === 'ok') return null;
  const code = entry.returnReasonCode;
  if (entry.http === 401 || entry.http === 403 || code === '30' || code === '20') return 'auth';
  if (code === '31' || code === '32') return 'auth';
  if (code === '22') return 'quota';
  if (code === '12' || entry.http === 404) return 'name';
  return 'other';
}

function oneLine(s, n) {
  return [...String(s).replace(/\s+/g, ' ').trim()].slice(0, n).join('');
}

// 한 번 부른다. 주소는 이 함수 안에서만 만들어지고 밖으로 나가지 않는다.
async function attempt(ctx, def, timeoutMs) {
  const entry = { http: null, ms: null, bytes: null, contentType: null, outcome: 'network' };
  let text = '';
  const t0 = ctx.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = new URL(ctx.relayBase + '/' + def.svc + '/' + def.op);
    url.searchParams.set('serviceKey', ctx.key);
    url.searchParams.set('type', def.type || 'json');
    url.searchParams.set('pageNo', String((def.params && def.params.pageNo) || 1));
    url.searchParams.set('numOfRows', String((def.params && def.params.numOfRows) || 100));
    for (const [k, v] of Object.entries(def.params || {})) {
      if (k !== 'pageNo' && k !== 'numOfRows') url.searchParams.set(k, String(v));
    }
    const res = await ctx.fetch(url.toString(), {
      method: 'GET',
      headers: { 'x-relay-secret': ctx.relaySecret, accept: def.type === 'xml' ? 'application/xml, text/xml, */*' : 'application/json, */*' },
      signal: controller.signal,
    });
    entry.http = res.status;
    entry.contentType = oneLine(ctx.scrubber.scrub(res.headers && res.headers.get ? res.headers.get('content-type') || '' : ''), 40);
    const buf = Buffer.from(await res.arrayBuffer());
    entry.bytes = buf.length;
    text = buf.toString('utf8');
    entry.outcome = 'parsed';
  } catch (e) {
    const aborted = controller.signal.aborted;
    entry.outcome = aborted ? 'timeout' : 'network';
    entry.err = { name: String((e && e.name) || 'Error').slice(0, 40), code: String((e && (e.code || (e.cause && e.cause.code))) || '').slice(0, 40) };
  } finally {
    clearTimeout(timer);
    entry.ms = ctx.now() - t0;
  }
  return { entry, text };
}

function classifyEntry(ctx, entry, text, def) {
  if (entry.outcome !== 'parsed') return null;
  if (ctx.scrubber.contains(text)) {
    entry.outcome = 'keyEcho';
    entry.keyEcho = true;
    return null;
  }
  const trimmed = text.trim();
  const parsed = parseResponse(text);
  if (parsed.gateway) {
    entry.returnReasonCode = oneLine(ctx.scrubber.scrub(parsed.gateway.code), 20);
    entry.errMsg = oneLine(ctx.scrubber.scrub(parsed.gateway.errMsg), 80);
    entry.outcome = 'gateway';
    return parsed;
  }
  if (entry.http !== 200) {
    entry.outcome = 'http';
    if (entry.http === 404) entry.notFoundBody = trimmed === 'Not Found';
    if (parsed.kind === 'text' || parsed.kind === 'empty') entry.bodyHead = oneLine(ctx.scrubber.scrub(trimmed), 80);
    else if (parsed.header) {
      entry.resultCode = oneLine(ctx.scrubber.scrub(parsed.header.resultCode), 10);
      entry.resultMsg = oneLine(ctx.scrubber.scrub(parsed.header.resultMsg), 80);
    }
    return parsed;
  }
  if (parsed.header) {
    entry.resultCode = oneLine(ctx.scrubber.scrub(parsed.header.resultCode), 10);
    entry.resultMsg = oneLine(ctx.scrubber.scrub(parsed.header.resultMsg), 80);
  }
  if (parsed.kind === 'text' || parsed.kind === 'empty') {
    entry.outcome = 'badbody';
    entry.bodyHead = oneLine(ctx.scrubber.scrub(trimmed), 80);
    return parsed;
  }
  if (!parsed.header || parsed.header.resultCode !== '00') {
    entry.outcome = 'result';
    return parsed;
  }
  entry.outcome = 'ok';
  entry.totalCount = parsed.totalCount;
  entry.itemCount = parsed.items.length;
  return parsed;
}

function timeLeft(ctx) {
  return ctx.maxMs - (ctx.now() - ctx.start);
}

function skipEntry(def, reason) {
  return { id: def.id, svc: def.svc, op: def.op, skipped: reason };
}

async function step(ctx, def) {
  const record = (e) => {
    ctx.calls.push(e);
    ctx.emit(JSON.stringify(slimEntry(e)));
    return e;
  };
  if (ctx.halt) return record(skipEntry(def, ctx.halt));
  for (const k of def.keys || []) if (ctx.dead.has(k)) return record(skipEntry(def, 'dead:' + k));
  if (ctx.callCount >= ctx.callCap) return record(skipEntry(def, 'cap'));
  if (timeLeft(ctx) < 3000) {
    ctx.timeLimitHit = true;
    return record(skipEntry(def, 'time'));
  }
  if (ctx.callCount > 0) await ctx.sleep(PAUSE_MS);

  const base = { id: def.id, svc: def.svc, op: def.op, params: {} };
  base.params.type = def.type || 'json';
  for (const [k, v] of Object.entries(def.params || {})) if (PARAM_WHITELIST.has(k)) base.params[k] = v;

  let attempts = 0;
  let entry;
  let text;
  let parsed = null;
  for (;;) {
    attempts += 1;
    ctx.callCount += 1;
    const r = await attempt(ctx, def, Math.min(ctx.callTimeoutMs, Math.max(1000, timeLeft(ctx) - 1000)));
    entry = r.entry;
    text = r.text;
    parsed = classifyEntry(ctx, entry, text, def);
    const retryable = entry.outcome !== 'keyEcho' && (entry.outcome === 'network' || (entry.http !== null && entry.http >= 500));
    if (retryable && attempts < 2 && ctx.callCount < ctx.callCap && timeLeft(ctx) > RETRY_WAIT_MS + 5000) {
      await ctx.sleep(RETRY_WAIT_MS);
      continue;
    }
    break;
  }
  Object.assign(entry, base);
  entry.attempts = attempts;

  if (entry.keyEcho) {
    // 본문은 버린다. 칸 윤곽을 만들지 않고 남은 호출을 멈춘다.
    ctx.halt = 'keyEcho';
    ctx.keyEchoAt = def.id;
    return record(entry);
  }

  if (entry.outcome === 'ok' && parsed) {
    const items = parsed.items;
    // 단건 조회: 돌아온 ITEM_SEQ 가 요청과 같은지
    const reqSeq = def.params && (def.params.item_seq || def.params.Item_seq || def.params.itemSeq);
    if (reqSeq) {
      const seqName = items.length ? Object.keys(items[0] || {}).find((n) => /^item_?seq$/i.test(n)) : null;
      entry.seqMatch = seqName ? items.every((it) => String(it[seqName]) === String(reqSeq)) : null;
    }
    const prof = profileItems(items, { valueCounts: items.length > 1 });
    entry.fields = prof.fields;
    if (def.extras === 'p1') entry.p1 = p1Extras(items, prof);
    if (def.window) entry.window = windowCheck(prof.fields, def.window.start, def.window.end);
    if (def.samples) {
      entry.samples = {};
      for (const [n, f] of Object.entries(prof.fields)) {
        if (!f.isDoc) continue;
        const v = items[0] && items[0][n];
        const s = typeof v === 'string' ? v : JSON.stringify(v);
        entry.samples[n] = [...ctx.scrubber.scrub(s)].slice(0, 400).join('');
      }
    }
    if (def.hash) {
      entry.docHashes = {};
      for (const [n, f] of Object.entries(prof.fields)) {
        if (!f.isDoc) continue;
        const ins = prof.docCells[0] && prof.docCells[0].get(n);
        if (ins) entry.docHashes[n] = { docType: ins.docType, form: ins.form, sha16: sha16(ins.text), textChars: ins.textChars };
      }
    }
  }

  const cls = failureClass(entry);
  entry.failure = cls;
  if (cls === 'auth') ctx.dead.add(def.group);
  if (cls === 'quota') ctx.dead.add(def.group);
  if (cls === 'name') ctx.dead.add('op:' + def.svc + '/' + def.op);
  return record(entry);
}

function slimEntry(e) {
  const { fields, p1, samples, docHashes, window: w, ...rest } = e;
  if (fields) rest.fieldCount = Object.keys(fields).length;
  if (p1) rest.docFilledItems = p1.docFilledItems;
  return { id: rest.id, op: rest.op, ...rest };
}

// ---------------------------------------------------------------------------
// 한 바퀴
// ---------------------------------------------------------------------------

const P2_TO_P10 = [
  ['P2', '202106092'],
  ['P3', '202603695'],
  ['P4', '198400991'],
  ['P5', '195700020'],
  ['P6', '202603729'],
  ['P7', '202303459'],
  ['P8', '201310620'],
  ['P9', '198100252'],
  ['P10', '202200464'],
];

const DUR_STEPS = [
  ['D1', 'getUsjntTabooInfoList03', { numOfRows: 1 }],
  ['D2', 'getPwnmTabooInfoList03', { numOfRows: 1 }],
  ['D3', 'getOdsnAtentInfoList03', { numOfRows: 1 }],
  ['D4', 'getSpcifyAgrdeTabooInfoList03', { numOfRows: 1 }],
  ['D5', 'getDurPrdlstInfoList03', { numOfRows: 100 }],
  ['D6', 'getDurPrdlstInfoList03', { numOfRows: 100, itemSeq: '202106092' }],
  ['D7', 'getCpctyAtentInfoList03', { numOfRows: 1 }],
  ['D8', 'getMdctnPdAtentInfoList03', { numOfRows: 1 }],
  ['D9', 'getEfcyDplctInfoList03', { numOfRows: 1 }],
  ['D10', 'getSeobangjeongPartitnAtentInfoList03', { numOfRows: 1 }],
  // 병용금기가 없는 품목과 있는 품목 하나씩. 0건일 때의 resultCode 와 totalCount 를 본다
  // (사이트의 병용금기 조회가 '없음'과 '실패'를 가르는 기준을 확인하는 용도).
  ['D11', 'getUsjntTabooInfoList03', { numOfRows: 1, itemSeq: '196900027' }],
  ['D12', 'getUsjntTabooInfoList03', { numOfRows: 1, itemSeq: '197500541' }],
];

function hp(id, svc, op, params, extra = {}) {
  return { id, svc, op, params, group: 'hp', keys: ['hp', 'op:' + svc + '/' + op], ...extra };
}

export async function runPlan(ctx) {
  // P0 대조 호출: 지금 매일 성공하는 07 목록. 실패하면 나머지를 부르지 않는다.
  const p0 = await step(ctx, hp('P0', SVC_07, 'getDrugPrdtPrmsnInq07', { numOfRows: 1 }, { group: 'p07', keys: [] }));
  if (p0.outcome !== 'ok') {
    if (!ctx.halt) {
      ctx.halt = 'P0-failed';
      ctx.stopReason = p0.http === 404 && p0.notFoundBody && /text\/plain/i.test(p0.contentType || '') ? 'relay-404' : 'p0-failed';
    }
    return;
  }

  const p1 = await step(ctx, hp('P1', SVC_08, OP_DTL, { pageNo: 1, numOfRows: 100 }, { extras: 'p1' }));
  if (ctx.halt) return;
  const p1HasDoc = p1.outcome === 'ok' && p1.p1 && p1.p1.docFields.length > 0;
  if (!p1HasDoc) {
    await step(ctx, { id: 'P17', svc: SVC_07, op: 'getDrugPrdtPrmsnDtlInq06', params: { numOfRows: 1 }, group: 'p07', keys: [] });
  }

  for (const [id, seq] of P2_TO_P10) {
    if (ctx.halt) return;
    const extra = { samples: id === 'P2', hash: id === 'P8' };
    await step(ctx, hp(id, SVC_08, OP_DTL, { pageNo: 1, numOfRows: 1, item_seq: seq }, extra));
    if (id === 'P2') {
      if (ctx.halt) return;
      await step(ctx, hp('P2x', SVC_08, OP_DTL, { pageNo: 1, numOfRows: 1, item_seq: seq }, { type: 'xml', samples: true }));
    }
  }

  const y = kstDate(ctx.now(), -1);
  const w7 = kstDate(ctx.now(), -7);
  const tail = [
    hp('P11', SVC_08, OP_DTL, { pageNo: 1, numOfRows: 100, start_change_date: y, end_change_date: y }, { window: { start: y, end: y } }),
    hp('P12', SVC_08, OP_DTL, { pageNo: 1, numOfRows: 100, start_change_date: w7, end_change_date: y }, { window: { start: w7, end: y } }),
    hp('P13', SVC_08, OP_DTL, { pageNo: 1, numOfRows: 200 }),
    hp('P14', SVC_08, OP_MCPN, { pageNo: 1, numOfRows: 100 }),
    hp('P15', SVC_08, OP_MCPN, { pageNo: 1, numOfRows: 100, Item_seq: '202106092' }),
    hp('P16', SVC_08, OP_LIST08, { pageNo: 1, numOfRows: 1 }),
  ];
  for (const def of tail) {
    if (ctx.halt) return;
    await step(ctx, def);
  }
  for (const [id, op, params] of DUR_STEPS) {
    if (ctx.halt) return;
    await step(ctx, { id, svc: SVC_DUR, op, params: { pageNo: 1, ...params }, group: 'dur', keys: ['dur', 'op:' + SVC_DUR + '/' + op] });
  }
}

// 자동 참고 판정(0-6 표). 최종 판정은 메인이 한다.
export function computeHints(calls, ctx) {
  const by = Object.fromEntries(calls.map((c) => [c.id, c]));
  const hints = [];
  const add = (id, text) => hints.push({ id, text });
  if (ctx.stopReason === 'relay-404') add('중계 404', 'P0 이 HTTP 404 이고 본문이 Not Found, content-type 이 text/plain 이라 중계가 거절한 것으로 보임(중계 비밀 값 불일치 가능). 나머지는 부르지 않음.');
  else if (ctx.stopReason === 'p0-failed') add('P0 실패', '대조 호출(07 목록)이 실패해 중계나 열쇠 문제로 보고 나머지는 부르지 않음.');
  if (ctx.keyEchoAt) add('바', ctx.keyEchoAt + ' 의 응답에 열쇠 꼴이 있어 칸 윤곽을 만들지 않고 남은 호출을 멈춤. 메인이 로그를 처음부터 읽어 확인.');
  if (ctx.timeLimitHit) add('시간', '전체 시간 상한에 걸려 남은 호출을 건너뜀.');
  const p1 = by.P1;
  if (p1 && !p1.skipped) {
    if (p1.failure === 'name') add('P1 이름 확인 실패', 'P1 이 코드 12 나 404 라 08 상세 오퍼레이션 이름이 틀렸을 수 있음. P17(07/06) 결과를 보고 포털 요청 주소 예시를 다시 읽을 것.');
    if (p1.failure === 'auth') add('다/라', 'P1 이 권한 오류(401, 403, 코드 30, 20, 31, 32). 허가정보 API 활용신청 상태와 기한, IP 제한 확인.');
    if (p1.failure === 'quota') add('한도', 'P1 이 하루 한도 초과(코드 22).');
    if (p1.outcome === 'ok') {
      const hasDoc = ['P1', 'P2', 'P2x', 'P8'].some((id) => by[id] && by[id].fields && Object.values(by[id].fields).some((f) => f.isDoc));
      if (!hasDoc) add('가', 'P1, P2, P2x, P8 어디에도 문서 꼴 칸이 없음.' + (by.P17 && by.P17.outcome === 'ok' ? ' P17(07/06)은 응답을 받음. 그 칸을 직접 볼 것.' : ''));
      const forms = new Set();
      for (const id of ['P1', 'P2', 'P2x', 'P8']) {
        const c = by[id];
        if (c && c.fields) for (const f of Object.values(c.fields)) if (f.isDoc) Object.keys(f.doc.forms).forEach((x) => forms.add(x));
      }
      if (forms.size) add('문서 꼴', '문서가 오는 꼴: ' + [...forms].sort().join(', ') + (forms.has('raw') || forms.has('cdata-wrapped') ? '' : '. 날것이 아니라 변환 입력을 그 꼴로 맞춰야 함.'));
      if (p1.p1) {
        const filled = p1.p1.docFilledItems;
        if (p1.itemCount > 0 && filled < p1.itemCount / 2) add('나', 'P1 ' + p1.itemCount + '건 가운데 문서 칸이 하나라도 찬 품목이 ' + filled + '건뿐. 갈래별 표(docFilledByClass)를 볼 것.');
      }
      if (typeof p1.totalCount === 'number' && (p1.totalCount < TOTAL_RANGE[0] || p1.totalCount > TOTAL_RANGE[1])) add('마', 'P1 totalCount ' + p1.totalCount + ' 이(가) 34142~51212 밖.');
      if (p1.ms > 60000) add('자', 'P1 이 60초를 넘게 걸림(' + p1.ms + ' ms).');
      const hasClass = p1.fields && Object.values(p1.fields).some((f) => f.values && Object.keys(f.values).some((v) => /완제|원료/.test(v)));
      if (!hasClass) add('카', 'P1 값 세기에서 완제와 원료를 가르는 칸을 못 찾음.');
    }
  }
  const singles = ['P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10'].map((id) => by[id]).filter((c) => c && c.outcome === 'ok');
  const bad = singles.filter((c) => c.seqMatch === false || c.totalCount !== 1);
  if (bad.length) add('사', '단건 조건이 안 먹는 호출: ' + bad.map((c) => c.id).join(', '));
  if (p1 && p1.outcome === 'ok' && by.P11 && by.P11.outcome === 'ok' && by.P12 && by.P12.outcome === 'ok' && by.P11.totalCount === p1.totalCount && by.P12.totalCount === p1.totalCount) {
    add('아', 'P11, P12 의 totalCount 가 P1 과 같아 변경일 조건이 안 먹는 것으로 보임.');
  }
  if (by.P14 && by.P14.outcome && by.P14.outcome !== 'ok' && !by.P14.skipped) add('차', 'P14(주성분 상세)가 오류(' + by.P14.outcome + ').');
  return hints;
}

// ---------------------------------------------------------------------------
// 글 만들기와 쓰기
// ---------------------------------------------------------------------------

function cell(s) {
  return String(s).replace(/\|/g, '/').replace(/\r?\n/g, ' ');
}

export function renderSummary(result) {
  const L = [];
  L.push('# 식약처 시험 호출 결과');
  L.push('');
  L.push('호출 ' + result.callCount + '번(상한 ' + result.callCap + '), 걸린 시간 ' + Math.round(result.elapsedMs / 1000) + '초' + (result.timeLimitHit ? ', 전체 시간 상한에 걸림' : '') + (result.stopped ? ', 멈춤: ' + result.stopped : ''));
  L.push('');
  L.push('## 참고 판정(자동. 최종 판정은 메인)');
  if (result.hints.length === 0) L.push('걸린 것 없음');
  for (const h of result.hints) L.push('- [' + h.id + '] ' + h.text);
  L.push('');
  L.push('## 호출');
  L.push('');
  L.push('| 번호 | 오퍼레이션 | 결과 | HTTP | ms | 바이트 | totalCount | 건수 | 메모 |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const c of result.calls) {
    const memo = [c.skipped ? '건너뜀 ' + c.skipped : '', c.resultCode ? 'resultCode ' + c.resultCode : '', c.returnReasonCode ? '코드 ' + c.returnReasonCode : '', c.errMsg || c.resultMsg || '', c.err ? c.err.name + ' ' + c.err.code : '', c.seqMatch === false ? 'ITEM_SEQ 다름' : '', c.attempts > 1 ? '다시 부름' : ''].filter(Boolean).join(' ');
    L.push('| ' + [c.id, c.op, c.outcome ?? '', c.http ?? '', c.ms ?? '', c.bytes ?? '', c.totalCount ?? '', c.itemCount ?? '', memo].map(cell).join(' | ') + ' |');
  }
  const p1 = result.calls.find((c) => c.id === 'P1');
  if (p1 && p1.fields) {
    L.push('');
    L.push('## P1 칸 목록');
    L.push('');
    L.push('| 칸 | 꼴 | 찬 건수 | 글 길이 최소 | 중앙 | 최대 | 서로 다른 값 | 값 세기 / 날짜 / 문서 |');
    L.push('|---|---|---|---|---|---|---|---|');
    for (const [n, f] of Object.entries(p1.fields)) {
      const extra = f.values ? JSON.stringify(f.values) : f.date ? f.date.format + ' ' + f.date.min + '~' + f.date.max : f.isDoc ? '문서 ' + JSON.stringify(f.doc.forms) : '';
      L.push('| ' + [n, f.kinds.join('/'), f.nonEmpty, f.length ? f.length.min : '', f.length ? f.length.median : '', f.length ? f.length.max : '', f.distinct ?? '', extra].map(cell).join(' | ') + ' |');
    }
    if (p1.p1) {
      L.push('');
      L.push('P1 추가 셈');
      L.push('');
      L.push('```json');
      L.push(JSON.stringify(p1.p1, null, 2));
      L.push('```');
    }
  }
  const docCalls = result.calls.filter((c) => c.fields && Object.values(c.fields).some((f) => f.isDoc));
  if (docCalls.length) {
    L.push('');
    L.push('## 문서 칸 윤곽');
    for (const c of docCalls) {
      for (const [n, f] of Object.entries(c.fields)) {
        if (!f.isDoc) continue;
        L.push('');
        L.push('### ' + c.id + ' ' + n);
        L.push('');
        L.push('```json');
        L.push(JSON.stringify(f.doc, null, 2));
        L.push('```');
      }
    }
  }
  return L.join('\n') + '\n';
}

// 파일로 쓰기 직전 마지막 검사. 열쇠 꼴이 있으면 아무것도 쓰지 않고 3 을 돌려준다.
export function writeResults({ result, outDir, scrubber, summaryPath, emit }) {
  const json = JSON.stringify(result, null, 2) + '\n';
  const md = renderSummary(result);
  if (scrubber.contains(json) || scrubber.contains(md)) {
    emit('결과에 열쇠 꼴이 있어 아무것도 쓰지 않음');
    return 3;
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'probe-result.json'), json, 'utf8');
  writeFileSync(join(outDir, 'summary.md'), md, 'utf8');
  if (summaryPath) appendFileSync(summaryPath, md, 'utf8');
  return 0;
}

// ---------------------------------------------------------------------------
// 진입
// ---------------------------------------------------------------------------

// env, fetch, 시계, 잠자기, 출력을 밖에서 받는다(시험에서 바꿔 끼움).
export async function run({ env, fetch: fetchImpl = globalThis.fetch, outDir, now = Date.now, sleep = defaultSleep, log = console.log, maxMs = DEFAULT_MAX_MS, callCap = CALL_CAP, callTimeoutMs = CALL_TIMEOUT_MS, summaryPath = null }) {
  const key = env.MFDS_API_KEY;
  const relayUrl = env.MFDS_RELAY_URL;
  const relaySecret = env.MFDS_RELAY_SECRET;
  const scrubber = createScrubber([key, relaySecret]);
  const emit = (line) => log(scrubber.scrub(line));

  // 설정 검사. 주소를 만들기 전에 한다. 어느 변수인지 이름만 말한다.
  const bad = [];
  if (typeof key !== 'string' || key.length < MIN_SECRET_LEN) bad.push('MFDS_API_KEY');
  if (typeof relaySecret !== 'string' || relaySecret.length < MIN_SECRET_LEN) bad.push('MFDS_RELAY_SECRET');
  let relayOk = typeof relayUrl === 'string' && relayUrl.startsWith('https://');
  if (relayOk) {
    try {
      new URL(relayUrl);
    } catch {
      relayOk = false;
    }
  }
  if (!relayOk) bad.push('MFDS_RELAY_URL');
  if (bad.length) {
    emit('설정 오류: 비었거나 형식이 맞지 않는 변수 ' + bad.join(', '));
    return { code: 4, result: null };
  }

  if (env.GITHUB_ACTIONS === 'true') for (const line of addMaskLines(scrubber.forms)) log(line);

  const start = now();
  const ctx = {
    fetch: fetchImpl,
    key,
    relaySecret,
    relayBase: relayUrl.replace(/\/+$/, ''),
    scrubber,
    now,
    sleep,
    emit,
    maxMs,
    start,
    callCap,
    callTimeoutMs,
    callCount: 0,
    calls: [],
    dead: new Set(),
    halt: null,
    stopReason: null,
    keyEchoAt: null,
    timeLimitHit: false,
  };

  await runPlan(ctx);

  const result = {
    tool: 'mfds-probe',
    startedAt: new Date(start).toISOString(),
    elapsedMs: now() - start,
    callCount: ctx.callCount,
    callCap,
    timeLimitHit: ctx.timeLimitHit,
    stopped: ctx.halt,
    calls: ctx.calls,
    hints: computeHints(ctx.calls, ctx),
  };
  const code = writeResults({ result, outDir, scrubber, summaryPath, emit });
  emit('호출 ' + ctx.callCount + '번, ' + Math.round(result.elapsedMs / 1000) + '초' + (ctx.halt ? ', 멈춤 ' + ctx.halt : ''));
  for (const h of result.hints) emit('[' + h.id + '] ' + h.text);
  const p1 = ctx.calls.find((c) => c.id === 'P1');
  if (p1 && p1.fields) emit('P1 칸 이름: ' + Object.keys(p1.fields).join(', '));
  if (ctx.halt) log('::warning::시험 호출이 중간에 멈췄습니다. 결과 파일의 hints 를 보세요');
  return { code, result };
}

function safeTag(x) {
  return String(x === undefined || x === null ? '' : x).replace(/[^A-Za-z0-9_.:-]/g, '?').slice(0, 60);
}

// 잡히지 않은 예외와 거절은 이름과 코드만 찍고 끝낸다(메시지와 주소에 열쇠가 섞일 수 있음).
export function installCrashHandlers(write = (s) => console.error(s), exit = (c) => process.exit(c)) {
  const onCrash = (e) => {
    const name = e && typeof e === 'object' ? e.name : typeof e;
    const code = e && typeof e === 'object' ? e.code ?? (e.cause && e.cause.code) : '';
    write('시험 호출 중단: ' + safeTag(name) + ' ' + safeTag(code));
    exit(4);
  };
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--doc-text') out.docText = argv[++i];
  }
  return out;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  installCrashHandlers();
  const args = parseArgs(argv);
  if (args.docText) {
    const xml = readFileSync(args.docText, 'utf8');
    const ins = inspectDoc(xml);
    if (!ins) {
      console.log('문서 꼴이 아님');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ form: ins.form, docType: ins.docType, textChars: ins.textChars, sha16: sha16(docText(xml)) }));
    return;
  }
  const outDir = resolve(args.out || 'probe-out');
  const { code } = await run({ env, outDir, summaryPath: env.GITHUB_STEP_SUMMARY || null });
  process.exitCode = code;
}

function isEntry() {
  if (!process.argv[1]) return false;
  const a = resolve(fileURLToPath(import.meta.url));
  const b = resolve(process.argv[1]);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isEntry()) await main();
