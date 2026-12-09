// docText: 날것, CDATA 로 싼 것, 문자 참조 꼴 셋이 같은 글을 낸다
import test from 'node:test';
import assert from 'node:assert/strict';
import { docText, inspectDoc, decodeEntities, sha16, normalizeDocValue } from '../lib/doc-text.mjs';
import { EE, UD, NB } from './helpers.mjs';

const wrapCdata = (x) => '<![CDATA[' + x + ']]>';
const charRef = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

test('세 꼴이 같은 글과 같은 해시를 낸다', () => {
  for (const x of [EE, UD, NB]) {
    const a = docText(x);
    assert.ok(a.length > 20);
    assert.equal(docText(wrapCdata(x)), a);
    assert.equal(docText(charRef(x)), a);
    assert.equal(sha16(docText(charRef(x))), sha16(a));
  }
  assert.equal(inspectDoc(EE).form, 'raw');
  assert.equal(inspectDoc(wrapCdata(EE)).form, 'cdata-wrapped');
  assert.equal(inspectDoc(charRef(EE)).form, 'char-ref');
});

test('표 안의 글과 위첨자 글자가 들어 있고 태그는 없다', () => {
  const t = docText(UD);
  assert.ok(!/<\/?[a-z]/i.test(t));
  assert.ok(t.includes('엔테카비르'));
  const st = inspectDoc(UD).stats;
  assert.ok(st.htmlTags.sup > 0 && st.htmlTags.td > 0);
  assert.ok(st.charRefs['&#x2022;'] >= 1);
});

test('빈 제목은 넣지 않고 제목이 있으면 넣는다', () => {
  const x = '<?xml version="1.0"?><DOC title="t" type="EE"><SECTION title="큰 제목"><ARTICLE title="작은 제목"><PARAGRAPH tagName="p" marginLeft="2"><![CDATA[본문 <b>굵게</b> &lt;90 mmHg]]></PARAGRAPH></ARTICLE></SECTION></DOC>';
  assert.equal(docText(x), '큰 제목\n작은 제목\n본문 굵게 <90 mmHg');
  const ins = inspectDoc(x);
  assert.equal(ins.stats.titledSections, 1);
  assert.equal(ins.stats.titledArticles, 1);
  assert.deepEqual(ins.stats.paragraphMarginLeft, { 2: 1 });
  assert.equal(ins.grammarMismatch, false);
});

test('태그가 아닌 < 는 지우지 않는다', () => {
  const x = '<DOC type="NB"><SECTION title=""><ARTICLE title=""><PARAGRAPH tagName="p"><![CDATA[혈압이 <90mmHg 이면 주의]]></PARAGRAPH></ARTICLE></SECTION></DOC>';
  assert.equal(docText(x), '혈압이 <90mmHg 이면 주의');
});

test('문서가 아닌 값은 null, 틀이 깨진 문서는 mismatch 로 표시하고 글은 남는다', () => {
  assert.equal(inspectDoc('그냥 글'), null);
  assert.equal(inspectDoc(''), null);
  const broken = '<DOC type="NB"><SECTION title=""><ARTICLE title=""><PARAGRAPH tagName="p"><![CDATA[열린 채 끝남]]></PARAGRAPH></DOC>';
  const ins = inspectDoc(broken);
  assert.equal(ins.grammarMismatch, true);
  assert.ok(ins.text.includes('열린 채 끝남'));
  const noFrame = inspectDoc('<![CDATA[<p>틀 없음</p>]]>');
  assert.equal(noFrame.grammarMismatch, true);
  assert.equal(noFrame.text, '틀 없음');
});

test('객체와 배열 꼴도 문서로 본다', () => {
  const o = inspectDoc({ DOC: { SECTION: { ARTICLE: { PARAGRAPH: ['첫째', '둘째'] } } } });
  assert.equal(o.form, 'object');
  assert.ok(o.text.includes('첫째'));
  assert.equal(inspectDoc([{ PARAGRAPH: 'x' }]).form, 'array');
});

test('줄표 글자 수를 센다', () => {
  const dash = String.fromCharCode(0x2013);
  const minus = String.fromCharCode(0x2212);
  const x = '<DOC type="NB"><SECTION title=""><ARTICLE title=""><PARAGRAPH tagName="p"><![CDATA[1' + dash + '2 ' + minus + '3 &#' + 8212 + '; ' + '&' + 'md' + 'ash;' + ']]></PARAGRAPH></ARTICLE></SECTION></DOC>';
  const d = inspectDoc(x).stats.dashChars;
  assert.equal(d['U+2013'], 1);
  assert.equal(d['U+2212'], 1);
  assert.equal(d['U+2014'], 2);
});

test('문자 참조 풀기: 한 번만, 모르는 이름은 그대로, 잘못된 숫자는 그대로', () => {
  const unknown = [];
  assert.equal(decodeEntities('&amp;lt; &#x2022; &#65; &foo; &#xD800; &#0;', (n) => unknown.push(n)), '&lt; • A &foo; &#xD800; &#0;');
  assert.deepEqual(unknown, ['foo']);
  assert.equal(normalizeDocValue('plain'), null);
});
