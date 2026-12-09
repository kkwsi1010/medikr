// 시험 도우미(시험 파일이 아니다). 가짜 fetch 와 출력 가로채기.
import { readFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScrubber } from '../lib/scrub.mjs';

export const FAKE_KEY = 'AB+/cd=Ef';
export const FAKE_SECRET = 'relay+/Secret=1';
export const RELAY = 'https://relay.example.test/api/mfds-relay';

const FIX = new URL('./fixtures/nedrug/', import.meta.url);
export const EE = readFileSync(new URL('201310620_EE.xml', FIX), 'utf8');
export const UD = readFileSync(new URL('201310620_UD.xml', FIX), 'utf8');
export const NB = readFileSync(new URL('202103392_NB.xml', FIX), 'utf8');

export function baseEnv(extra = {}) {
  return { MFDS_API_KEY: FAKE_KEY, MFDS_RELAY_URL: RELAY, MFDS_RELAY_SECRET: FAKE_SECRET, ...extra };
}

export function tmpOut() {
  // 지우지 않는다(지우기 금지 규칙). 임시 폴더에 남는다.
  return join(mkdtempSync(join(tmpdir(), 'probe-test-')), 'out');
}

export function allFiles(dir) {
  try {
    return readdirSync(dir).map((n) => join(dir, n));
  } catch {
    return [];
  }
}

export function readAll(dir) {
  return allFiles(dir).map((f) => readFileSync(f, 'utf8')).join('\n');
}

// 이 꼴들이 어디에도 없어야 한다.
export function forbidden() {
  const sc = createScrubber([FAKE_KEY, FAKE_SECRET]);
  return [...sc.forms, 'serviceKey'];
}

export function assertNoSecret(assert, text, label) {
  for (const f of forbidden()) assert.ok(!String(text).includes(f), (label || 'text') + ' 에 ' + (f === 'serviceKey' ? 'serviceKey' : '열쇠 꼴') + ' 이(가) 있음');
}

// console 에 찍히는 것을 모은다(시험 실행기가 stdout 을 쓰므로 stdout 자체는 건드리지 않는다).
export async function capture(fn) {
  const lines = [];
  const saved = {};
  for (const k of ['log', 'error', 'warn', 'info', 'debug']) {
    saved[k] = console[k];
    console[k] = (...a) => lines.push(a.map(String).join(' '));
  }
  try {
    const value = await fn();
    return { value, lines };
  } finally {
    for (const k of Object.keys(saved)) console[k] = saved[k];
  }
}

const SEQS = ['202106092', '202603695', '198400991', '195700020', '202603729', '202303459', '201310620', '198100252', '202200464'];

export function makeItem(i, seq) {
  const otc = i % 2 === 0;
  return {
    ITEM_SEQ: seq ?? String(200000000 + i),
    ITEM_NAME: '시험약' + i,
    ENTP_NAME: '시험업체' + (i % 3),
    SPCLTY_DIV: otc ? '일반의약품' : '전문의약품',
    PRDUCT_TYPE: i % 10 === 9 ? '원료의약품' : '완제의약품',
    ITEM_PERMIT_DATE: '2021' + String(1 + (i % 12)).padStart(2, '0') + '15',
    CHANGE_DATE: '20261208',
    CANCEL_NAME: '정상',
    EE_DOC_DATA: i % 5 === 4 ? '' : EE,
    UD_DOC_DATA: UD,
    NB_DOC_DATA: NB,
  };
}

export function jsonBody(items, total = items.length) {
  return JSON.stringify({ header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' }, body: { pageNo: 1, totalCount: total, numOfRows: items.length, items } });
}

export function xmlBody(items, total = items.length) {
  const esc = (v) => (typeof v === 'string' && v.startsWith('<?xml') ? '<![CDATA[' + v + ']]>' : String(v));
  const rows = items.map((it) => '<item>' + Object.entries(it).map(([k, v]) => '<' + k + '>' + esc(v) + '</' + k + '>').join('') + '</item>').join('');
  return '<?xml version="1.0" encoding="UTF-8"?><response><header><resultCode>00</resultCode><resultMsg>NORMAL SERVICE.</resultMsg></header><body><items>' + rows + '</items><numOfRows>' + items.length + '</numOfRows><pageNo>1</pageNo><totalCount>' + total + '</totalCount></body></response>';
}

// 기본 가짜 서버. override(url, init) 가 Response 를 주면 그것을 쓴다.
export function makeFetch({ override, record } = {}) {
  return async (urlStr, init) => {
    const url = new URL(urlStr);
    if (record) record.push({ url: urlStr, headers: init && init.headers });
    if (override) {
      const r = await override(url, init);
      if (r) return r;
    }
    const op = url.pathname.split('/').pop();
    const q = url.searchParams;
    const n = Number(q.get('numOfRows') || 100);
    const seq = q.get('item_seq') || q.get('Item_seq') || q.get('itemSeq');
    const asXml = q.get('type') === 'xml';
    const body = (items, total) => new Response(asXml ? xmlBody(items, total) : jsonBody(items, total), { status: 200, headers: { 'content-type': asXml ? 'application/xml' : 'application/json' } });
    if (op === 'getDrugPrdtPrmsnInq07') return body([makeItem(0)], 42677);
    if (op === 'getDrugPrdtPrmsnDtlInq08') {
      if (seq) return body([makeItem(1, seq)], 1);
      if (q.get('start_change_date')) return body(Array.from({ length: 7 }, (_, i) => makeItem(i)), 7);
      return body(Array.from({ length: Math.min(n, 100) }, (_, i) => makeItem(i)), 42719);
    }
    if (op === 'getDrugPrdtMcpnDtlInq08') {
      const rows = seq ? [{ ITEM_SEQ: seq, MTRAL_NM: '성분', QNT: '500mg' }] : Array.from({ length: 5 }, (_, i) => ({ ITEM_SEQ: String(200000000 + i), MTRAL_NM: '성분' + i }));
      return body(rows, seq ? 1 : 126871);
    }
    if (op === 'getDrugPrdtPrmsnInq08') return body([makeItem(0)], 42719);
    return body([{ ITEM_SEQ: seq || '202106092', ITEM_NAME: '시험' }], 1234);
  };
}

export const noSleep = async () => {};
