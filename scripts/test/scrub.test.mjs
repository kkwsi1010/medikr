// T-S1 열쇠 가리기
import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrubber, maskForms, addMaskLines } from '../lib/scrub.mjs';
import { FAKE_KEY, FAKE_SECRET } from './helpers.mjs';

test('T-S1 열쇠의 세 꼴이 모두 가려진다', () => {
  const sc = createScrubber([FAKE_KEY]);
  const forms = [FAKE_KEY, encodeURIComponent(FAKE_KEY), new URLSearchParams({ k: FAKE_KEY }).toString().slice(2)];
  assert.notEqual(forms[0], forms[1]);
  for (const f of forms) {
    const out = sc.scrub('앞 ' + f + ' 뒤 ' + f);
    assert.equal(out, '앞 [KEY] 뒤 [KEY]');
    assert.ok(sc.contains('x' + f + 'y'));
  }
  assert.ok(!sc.contains('아무 글'));
});

test('T-S1 serviceKey= 뒤의 값은 어떤 값이든 가려진다', () => {
  const sc = createScrubber([FAKE_KEY]);
  assert.equal(sc.scrub('https://a.test/x?serviceKey=zzzUNKNOWN&type=json'), 'https://a.test/x?serviceKey=[KEY]&type=json');
  assert.equal(sc.scrub('x-relay-secret: abcdef'), 'x-relay-secret: [KEY]');
});

test('T-S1 소문자 퍼센트 꼴과 JSON 이스케이프 꼴도 가린다', () => {
  const k = 'a"b+c/d=e&f';
  const sc = createScrubber([k]);
  for (const f of maskForms(k)) assert.ok(sc.contains(f), f);
  assert.equal(sc.scrub(encodeURIComponent(k).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())), '[KEY]');
  assert.equal(sc.scrub(JSON.stringify(k).slice(1, -1)), '[KEY]');
});

test('T-S1 둘 이상의 비밀 값, 빈 값은 무시', () => {
  const sc = createScrubber([FAKE_KEY, '', undefined, FAKE_SECRET]);
  assert.equal(sc.scrub(FAKE_SECRET + FAKE_KEY), '[KEY][KEY]');
});

test('add-mask 줄은 줄바꿈이 든 값을 뺀다', () => {
  const lines = addMaskLines(['abc', 'x\ny']);
  assert.deepEqual(lines, ['::add-mask::abc']);
});

test('T-S1 공백이 든 열쇠는 URLSearchParams 꼴(+)도 가려진다', () => {
  const k = 'AB cd+Ef/gh';
  const plusForm = new URLSearchParams({ k }).toString().slice(2);
  assert.notEqual(plusForm, encodeURIComponent(k));
  const sc = createScrubber([k]);
  assert.equal(sc.scrub('q=' + plusForm), 'q=[KEY]');
});
