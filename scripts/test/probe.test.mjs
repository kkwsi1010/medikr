// 시험 호출 본체(S0). 가짜 fetch 와 가짜 열쇠로 돈다. 식약처, 중계, 네트워크에는 닿지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, profileItems, parseResponse, writeResults, CALL_CAP } from '../mfds-probe.mjs';
import { createScrubber } from '../lib/scrub.mjs';
import { FAKE_KEY, FAKE_SECRET, RELAY, baseEnv, tmpOut, allFiles, readAll, assertNoSecret, capture, makeItem, jsonBody, makeFetch, noSleep, EE, UD, NB } from './helpers.mjs';

const PROBE = fileURLToPath(new URL('../mfds-probe.mjs', import.meta.url));

async function go(opts = {}) {
  const outDir = opts.outDir ?? tmpOut();
  const logs = [];
  const cap = await capture(() => run({ env: baseEnv(), outDir, sleep: noSleep, log: (l) => logs.push(l), ...opts }));
  return { ...cap.value, outDir, logs, captured: cap.lines };
}

function byId(result) {
  return Object.fromEntries(result.calls.map((c) => [c.id, c]));
}

test('T-S2 한 바퀴: 호출 수 30, 출력과 파일 어디에도 열쇠 꼴과 serviceKey 가 없다', async () => {
  const record = [];
  const r = await go({ fetch: makeFetch({ record }) });
  assert.equal(r.code, 0);
  assert.equal(r.result.callCount, 30);
  assert.ok(r.result.callCount <= CALL_CAP);
  assert.equal(record.length, 30);
  // 시험이 뜻이 있으려면 실제 요청에는 열쇠와 중계 비밀 값이 실려야 한다
  assert.ok(record[0].url.includes('serviceKey='));
  assert.equal(record[0].headers['x-relay-secret'], FAKE_SECRET);
  assert.ok(record[0].url.startsWith(RELAY + '/DrugPrdtPrmsnInfoService07/getDrugPrdtPrmsnInq07?'));
  assertNoSecret(assert, [...r.logs, ...r.captured].join('\n'), '출력');
  const files = allFiles(r.outDir);
  assert.equal(files.length, 2);
  assertNoSecret(assert, readAll(r.outDir), '결과 파일');
  const ids = r.result.calls.map((c) => c.id);
  assert.deepEqual(ids.slice(0, 4), ['P0', 'P1', 'P2', 'P2x']);
  assert.ok(ids.includes('D10'));
  assert.ok(!ids.includes('P17'));
});

test('T-S2 결과 파일에는 조건 이름 화이트리스트만 남는다', async () => {
  const r = await go({ fetch: makeFetch() });
  const json = JSON.parse(readFileSync(join(r.outDir, 'probe-result.json'), 'utf8'));
  for (const c of json.calls) for (const k of Object.keys(c.params || {})) assert.ok(['type', 'pageNo', 'numOfRows', 'item_seq', 'Item_seq', 'itemSeq', 'start_change_date', 'end_change_date'].includes(k), k);
  assert.ok(!JSON.stringify(json).includes(RELAY));
});

test('T-S2 P1 칸 윤곽: 문서 칸, 갈래별 표, 정렬, 날짜 꼴', async () => {
  const r = await go({ fetch: makeFetch() });
  const p1 = byId(r.result).P1;
  assert.equal(p1.itemCount, 100);
  assert.equal(p1.fields.EE_DOC_DATA.isDoc, true);
  assert.equal(p1.fields.EE_DOC_DATA.doc.forms.raw, 80);
  assert.deepEqual(p1.p1.docFields, ['EE_DOC_DATA', 'NB_DOC_DATA', 'UD_DOC_DATA']);
  assert.equal(p1.p1.docFilledItems, 100);
  assert.deepEqual(p1.fields.SPCLTY_DIV.values, { 일반의약품: 50, 전문의약품: 50 });
  assert.equal(p1.p1.docFilledByClass.SPCLTY_DIV['일반의약품'].EE_DOC_DATA, 40);
  assert.equal(p1.p1.docTextGroups.largest, 80);
  assert.equal(p1.p1.itemSeq.order, 'asc');
  assert.equal(p1.p1.itemSeq.duplicates, 0);
  assert.equal(p1.fields.CHANGE_DATE.date.format, 'YYYYMMDD');
  assert.equal(p1.p1.cancelFields.CANCEL_NAME.nonEmpty, 100);
  // 완제와 원료 칸이 값 세기에 잡히므로 '카' 판정은 없다
  assert.ok(!r.result.hints.some((h) => h.id === '카'));
});

test('T-S2 단건 호출: 값 세기 없음, P2 는 앞 400자, P8 은 해시, P2x 는 xml 로 문서가 CDATA 꼴', async () => {
  const r = await go({ fetch: makeFetch() });
  const by = byId(r.result);
  assert.equal(by.P2.seqMatch, true);
  assert.equal(by.P2.totalCount, 1);
  assert.equal(by.P2.fields.SPCLTY_DIV.values, undefined);
  assert.ok(by.P2.samples.EE_DOC_DATA.length <= 400);
  assert.equal(by.P3.samples, undefined);
  assert.equal(Object.keys(by.P8.docHashes).length, 3);
  assert.ok(/^[0-9a-f]{16}$/.test(by.P8.docHashes.EE_DOC_DATA.sha16));
  assert.equal(by.P8.docHashes.EE_DOC_DATA.docType, 'EE');
  assert.equal(by.P2x.params.type, 'xml');
  assert.equal(by.P2x.fields.EE_DOC_DATA.doc.forms['cdata-wrapped'], 1);
});

test('T-S2 변경일 창: 날짜 칸이 창 안에 드는지 기록', async () => {
  const now = Date.UTC(2026, 11, 10, 3, 0, 0);
  const r = await go({ fetch: makeFetch(), now: () => now });
  const by = byId(r.result);
  assert.equal(by.P11.params.start_change_date, '20261209');
  assert.equal(by.P11.params.end_change_date, '20261209');
  assert.equal(by.P12.params.start_change_date, '20261203');
  assert.equal(by.P11.window.CHANGE_DATE.inside, false);
  assert.equal(by.P12.window.CHANGE_DATE.inside, true);
});

test('T-S3 응답에 열쇠가 섞이면 keyEcho 한 줄만 남기고 남은 호출을 멈춘다', async () => {
  const echo = makeFetch({
    override: (url) => {
      if (url.pathname.endsWith('DtlInq08') && !url.searchParams.get('item_seq') && !url.searchParams.get('start_change_date') && url.searchParams.get('numOfRows') === '100') {
        return new Response(jsonBody([{ ...makeItem(1), ECHO: 'q=' + encodeURIComponent(FAKE_KEY) }]), { status: 200 });
      }
      return null;
    },
  });
  const r = await go({ fetch: echo });
  assert.equal(r.code, 0);
  const by = byId(r.result);
  assert.equal(by.P1.keyEcho, true);
  assert.equal(by.P1.fields, undefined);
  assert.equal(by.P1.itemCount, undefined);
  assert.equal(r.result.stopped, 'keyEcho');
  assert.equal(by.P2, undefined);
  assert.equal(r.result.callCount, 2);
  assert.ok(r.result.hints.some((h) => h.id === '바'));
  assertNoSecret(assert, [...r.logs, ...r.captured].join('\n') + readAll(r.outDir), '출력과 파일');
});

test('T-S3 결과에 열쇠 꼴이 있으면 파일을 쓰지 않고 종료 코드 3', () => {
  const outDir = tmpOut();
  const sc = createScrubber([FAKE_KEY, FAKE_SECRET]);
  const result = { callCount: 0, callCap: 32, elapsedMs: 0, hints: [], calls: [{ id: 'X', note: 'leak ' + encodeURIComponent(FAKE_KEY) }] };
  const lines = [];
  const code = writeResults({ result, outDir, scrubber: sc, summaryPath: null, emit: (l) => lines.push(l) });
  assert.equal(code, 3);
  assert.equal(existsSync(outDir), false);
  assert.ok(lines.length === 1 && !lines[0].includes(FAKE_KEY));
});

test('T-S4 칸 윤곽: 값 세기는 12개 이하, 30자 이하만', () => {
  const items = [];
  for (let i = 0; i < 40; i++) {
    items.push({ SEQ: String(100000000 + i), FEW: ['가', '나', '다'][i % 3], MANY: '값' + (i % 13), LONG: i % 2 ? 'x'.repeat(31) : 'y', D8: '2026010' + (1 + (i % 9)), D10: '2026.01.0' + (1 + (i % 9)), D14: '2026010112000' + (i % 10), EMPTY: '', NUM: i });
  }
  const { fields } = profileItems(items, { valueCounts: true });
  assert.ok(fields.FEW.values);
  assert.equal(fields.MANY.values, undefined);
  assert.equal(fields.LONG.values, undefined);
  assert.equal(fields.SEQ.values, undefined);
  assert.equal(fields.D8.date.format, 'YYYYMMDD');
  assert.equal(fields.D10.date.format, 'YYYY.MM.DD');
  assert.equal(fields.D14.date.format, 'YYYYMMDDhhmmss');
  assert.equal(fields.EMPTY.nonEmpty, 0);
  assert.deepEqual(fields.NUM.kinds, ['number']);
  const one = profileItems(items.slice(0, 1), { valueCounts: false });
  assert.equal(one.fields.FEW.values, undefined);
  assert.ok(one.fields.FEW.length);
});

test('T-S4 문서 꼴 판정: 날것, CDATA, 문자 참조, 객체', () => {
  const charRef = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const items = [
    { A: EE, B: '<![CDATA[' + UD + ']]>', C: charRef(NB), D: { PARAGRAPH: ['글'] }, E: '평범한 글' },
  ];
  const { fields } = profileItems(items, { valueCounts: false });
  assert.equal(fields.A.doc.forms.raw, 1);
  assert.equal(fields.B.doc.forms['cdata-wrapped'], 1);
  assert.equal(fields.C.doc.forms['char-ref'], 1);
  assert.equal(fields.D.doc.forms.object, 1);
  assert.equal(fields.E.isDoc, undefined);
});

test('응답 해석: 정상, 0건(빈 문자열 items), 게이트웨이 JSON 과 XML, 오류 XML', () => {
  assert.equal(parseResponse(jsonBody([makeItem(0)])).items.length, 1);
  const zero = parseResponse('{"header":{"resultCode":"00","resultMsg":"OK"},"body":{"totalCount":0,"items":""}}');
  assert.equal(zero.totalCount, 0);
  assert.deepEqual(zero.items, []);
  const wrapped = parseResponse('{"response":{"header":{"resultCode":"00","resultMsg":"OK"},"body":{"totalCount":1,"items":{"item":{"A":"1"}}}}}');
  assert.deepEqual(wrapped.items, [{ A: '1' }]);
  const gw = parseResponse('{"OpenAPI_ServiceResponse":{"cmmMsgHeader":{"errMsg":"SERVICE ERROR","returnReasonCode":"30"}}}');
  assert.equal(gw.gateway.code, '30');
  const gwx = parseResponse('<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnReasonCode>12</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>');
  assert.equal(gwx.gateway.code, '12');
  assert.equal(parseResponse('<html>x</html>').header, null);
  assert.equal(parseResponse('Not Found').kind, 'text');
  assert.equal(parseResponse('').kind, 'empty');
  assert.equal(parseResponse('{bad').kind, 'text');
});

test('P0 가 중계 404(Not Found, text/plain)면 나머지를 부르지 않고 중계 문제로 끝낸다', async () => {
  const record = [];
  const f = makeFetch({ record, override: () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain;charset=UTF-8' } }) });
  const r = await go({ fetch: f });
  assert.equal(r.code, 0);
  assert.equal(record.length, 1);
  const by = byId(r.result);
  assert.equal(by.P0.notFoundBody, true);
  assert.equal(by.P0.http, 404);
  assert.equal(r.result.stopped, 'P0-failed');
  assert.ok(r.result.hints.some((h) => h.id === '중계 404'));
  assert.equal(by.P1, undefined);
});

test('식약처 쪽 404(HTML)는 중계 404 로 보지 않는다', async () => {
  const f = makeFetch({ override: () => new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } }) });
  const r = await go({ fetch: f });
  assert.ok(r.result.hints.some((h) => h.id === 'P0 실패'));
  assert.ok(!r.result.hints.some((h) => h.id === '중계 404'));
});

test('P1 이 코드 12 면 P17 을 부르고 같은 오퍼레이션 호출은 건너뛰며 다른 오퍼레이션은 부른다', async () => {
  const f = makeFetch({
    override: (url) => {
      if (url.pathname.endsWith('/getDrugPrdtPrmsnDtlInq08')) {
        return new Response('{"OpenAPI_ServiceResponse":{"cmmMsgHeader":{"errMsg":"SERVICE ERROR","returnAuthMsg":"x","returnReasonCode":"12"}}}', { status: 200 });
      }
      return null;
    },
  });
  const r = await go({ fetch: f });
  const by = byId(r.result);
  assert.equal(by.P1.failure, 'name');
  assert.equal(by.P1.returnReasonCode, '12');
  assert.equal(by.P17.outcome, 'ok');
  assert.ok(by.P2.skipped.startsWith('dead:'));
  assert.ok(by.P13.skipped);
  assert.equal(by.P14.outcome, 'ok');
  assert.equal(by.P16.outcome, 'ok');
  assert.equal(by.D1.outcome, 'ok');
  assert.ok(r.result.hints.some((h) => h.id === 'P1 이름 확인 실패'));
});

test('권한 오류(코드 30)면 허가정보 호출은 모두 건너뛰고 DUR 은 부른다', async () => {
  let first = true;
  const f = makeFetch({
    override: (url) => {
      if (url.pathname.includes('Service08')) return new Response('<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>', { status: 200 });
      first = false;
      return null;
    },
  });
  const r = await go({ fetch: f });
  const by = byId(r.result);
  assert.equal(by.P1.failure, 'auth');
  assert.ok(by.P14.skipped);
  assert.equal(by.D1.outcome, 'ok');
  assert.ok(r.result.hints.some((h) => h.id === '다/라'));
  assert.equal(first, false);
});

test('5xx 는 한 번 다시 부르고(다시 부른 것도 셈) 본문에 열쇠가 없으면 계속 간다', async () => {
  let n = 0;
  const f = makeFetch({
    override: (url) => {
      if (url.pathname.endsWith('getDrugPrdtPrmsnInq07')) {
        n += 1;
        return n === 1 ? new Response('upstream fetch failed: connect timeout', { status: 502 }) : null;
      }
      return null;
    },
  });
  const r = await go({ fetch: f });
  assert.equal(byId(r.result).P0.attempts, 2);
  assert.equal(byId(r.result).P0.outcome, 'ok');
  assert.equal(r.result.callCount, 31);
});

test('5xx 본문에 열쇠가 섞이면 다시 부르지 않고 keyEcho 로 멈춘다', async () => {
  const f = makeFetch({ override: () => new Response('upstream fetch failed: ' + FAKE_KEY, { status: 502 }) });
  const r = await go({ fetch: f });
  assert.equal(r.result.callCount, 1);
  assert.equal(byId(r.result).P0.keyEcho, true);
  assert.equal(r.result.stopped, 'keyEcho');
  assertNoSecret(assert, [...r.logs, ...r.captured].join('\n') + readAll(r.outDir), '출력과 파일');
});

test('한도 넘음(코드 22)이면 그 API 호출을 멈춘다', async () => {
  const f = makeFetch({
    override: (url) => (url.pathname.endsWith('getDrugPrdtPrmsnDtlInq08') && url.searchParams.get('numOfRows') === '100' && !url.searchParams.get('start_change_date')
      ? new Response('{"OpenAPI_ServiceResponse":{"cmmMsgHeader":{"errMsg":"LIMITED","returnReasonCode":"22"}}}', { status: 200 })
      : null),
  });
  const r = await go({ fetch: f });
  assert.equal(byId(r.result).P1.failure, 'quota');
  assert.ok(byId(r.result).P2.skipped);
  assert.ok(r.result.hints.some((h) => h.id === '한도'));
});

test('시간 초과는 다시 부르지 않고 죽지 않는다', async () => {
  const f = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted ' + url), { name: 'AbortError' }))));
  const r = await go({ fetch: f, callTimeoutMs: 40 });
  assert.equal(r.code, 0);
  assert.equal(byId(r.result).P0.outcome, 'timeout');
  assert.equal(byId(r.result).P0.attempts, 1);
  assert.equal(byId(r.result).P0.err.name, 'AbortError');
  assertNoSecret(assert, [...r.logs, ...r.captured].join('\n') + readAll(r.outDir), '출력과 파일');
});

test('던지는 가짜 fetch: 메시지에 열쇠가 든 주소가 있어도 이름과 코드만 남는다', async () => {
  const f = (url) => {
    const e = new TypeError('Failed to parse URL from ' + url);
    e.code = 'ERR_INVALID_URL';
    e.input = url;
    e.cause = { code: 'ECONNRESET' };
    throw e;
  };
  const r = await go({ fetch: f });
  assert.equal(r.code, 0);
  assert.equal(r.result.callCount, 2);
  assert.deepEqual(byId(r.result).P0.err, { name: 'TypeError', code: 'ERR_INVALID_URL' });
  assertNoSecret(assert, [...r.logs, ...r.captured].join('\n') + readAll(r.outDir), '출력과 파일');
});

test('전체 시간 상한: 남은 호출을 건너뛰고 받은 것까지 결과를 쓴다', async () => {
  let clock = 1_000_000;
  const inner = makeFetch();
  const f = async (u, i) => {
    clock += 100_000;
    return inner(u, i);
  };
  const r = await go({ fetch: f, now: () => clock, maxMs: 11 * 60 * 1000 });
  assert.equal(r.code, 0);
  assert.equal(r.result.timeLimitHit, true);
  assert.ok(r.result.calls.some((c) => c.skipped === 'time'));
  assert.ok(r.result.callCount < 30);
  assert.equal(existsSync(join(r.outDir, 'probe-result.json')), true);
  assert.ok(r.result.hints.some((h) => h.id === '시간'));
});

test('호출 수 상한', async () => {
  const r = await go({ fetch: makeFetch(), callCap: 5 });
  assert.equal(r.result.callCount, 5);
  assert.equal(r.result.calls.filter((c) => c.skipped === 'cap').length, 30 - 5);
});

test('설정 검사: 비었거나 형식이 틀리면 주소를 만들기 전에 끝(종료 코드 4)하고 열쇠를 찍지 않는다', async () => {
  const cases = [
    baseEnv({ MFDS_RELAY_URL: '' }),
    baseEnv({ MFDS_RELAY_URL: 'http://relay.example.test/x' }),
    baseEnv({ MFDS_RELAY_URL: 'https://[bad' }),
    baseEnv({ MFDS_API_KEY: '' }),
    baseEnv({ MFDS_API_KEY: 'short' }),
    baseEnv({ MFDS_RELAY_SECRET: undefined }),
  ];
  for (const env of cases) {
    let called = 0;
    const logs = [];
    const cap = await capture(() => run({ env, outDir: tmpOut(), fetch: async () => (called++, new Response('')), log: (l) => logs.push(l), sleep: noSleep }));
    assert.equal(cap.value.code, 4);
    assert.equal(called, 0);
    assert.ok(logs[0].startsWith('설정 오류'));
    assertNoSecret(assert, [...logs, ...cap.lines].join('\n'), '설정 오류 출력');
  }
});

test('GITHUB_ACTIONS 일 때만 add-mask 줄을 찍고, 그 줄에서만 열쇠가 보인다', async () => {
  const r = await go({ env: baseEnv({ GITHUB_ACTIONS: 'true' }), fetch: makeFetch() });
  const masks = r.logs.filter((l) => l.startsWith('::add-mask::'));
  assert.ok(masks.length >= 2);
  assert.ok(masks.some((l) => l === '::add-mask::' + FAKE_KEY));
  const rest = r.logs.filter((l) => !l.startsWith('::add-mask::')).join('\n');
  assertNoSecret(assert, rest, '가리기 줄 밖');
  assertNoSecret(assert, readAll(r.outDir), '파일');
  const plain = await go({ fetch: makeFetch() });
  assert.ok(!plain.logs.some((l) => l.startsWith('::add-mask::')));
});

test('요약 파일은 GITHUB_STEP_SUMMARY 경로에도 덧붙고 열쇠가 없다', async () => {
  const dir = tmpOut();
  mkdirSync(dir, { recursive: true });
  const sp = join(dir, 'step-summary.md');
  writeFileSync(sp, '');
  const r = await go({ fetch: makeFetch(), summaryPath: sp });
  const s = readFileSync(sp, 'utf8');
  assert.ok(s.includes('식약처 시험 호출 결과'));
  assert.ok(s.includes('P1 칸 목록'));
  assertNoSecret(assert, s, '요약');
  assert.equal(r.code, 0);
});

test('결과 글에 긴 줄표와 짧은 줄표 글자가 없다', async () => {
  const r = await go({ fetch: makeFetch() });
  const text = readAll(r.outDir);
  for (const ch of text) {
    const c = ch.codePointAt(0);
    assert.ok(!(c >= 0x2012 && c <= 0x2015), 'U+' + c.toString(16));
  }
});

test('잡히지 않은 예외 처리기: 이름과 코드만 찍고 종료 코드 4', () => {
  const code = `
    import { installCrashHandlers } from ${JSON.stringify(new URL('../mfds-probe.mjs', import.meta.url).href)};
    installCrashHandlers();
    const e = new Error('Failed to parse URL from /Svc/Op?serviceKey=${FAKE_KEY}');
    e.code = 'ERR_INVALID_URL';
    e.input = '/Svc/Op?serviceKey=${FAKE_KEY}';
    throw e;
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 4);
  assertNoSecret(assert, r.stdout + r.stderr, '자식 출력');
  assert.ok(r.stderr.includes('Error ERR_INVALID_URL'));
});

test('잡히지 않은 거절도 같다', () => {
  const code = `
    import { installCrashHandlers } from ${JSON.stringify(new URL('../mfds-probe.mjs', import.meta.url).href)};
    installCrashHandlers();
    Promise.reject(new TypeError('boom ${FAKE_KEY}'));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 4);
  assertNoSecret(assert, r.stdout + r.stderr, '자식 출력');
  assert.ok(r.stderr.includes('TypeError'));
});

test('명령줄로 돌리면 설정이 비었을 때 종료 코드 4 이고 아무것도 쓰지 않는다', () => {
  const out = tmpOut();
  const r = spawnSync(process.execPath, [PROBE, '--out', out], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MFDS_RELAY_URL: '' } });
  assert.equal(r.status, 4);
  assert.equal(existsSync(out), false);
  assert.ok(r.stdout.includes('설정 오류'));
});

test('T-S5 지역 해시 모드: 열쇠 없이 해시를 찍고 같은 파일은 같은 값', () => {
  const file = fileURLToPath(new URL('./fixtures/nedrug/201310620_UD.xml', import.meta.url));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const a = spawnSync(process.execPath, [PROBE, '--doc-text', file], { encoding: 'utf8', env });
  const b = spawnSync(process.execPath, [PROBE, '--doc-text', file], { encoding: 'utf8', env });
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
  const j = JSON.parse(a.stdout);
  assert.equal(j.docType, 'UD');
  assert.ok(/^[0-9a-f]{16}$/.test(j.sha16));
  assert.ok(j.textChars > 100);
  assert.ok(!a.stdout.includes('fixtures'));
});
