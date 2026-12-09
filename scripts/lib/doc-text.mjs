// 식약처 허가 문서(효능효과, 용법용량, 사용상의 주의사항)에서 비교용 글을 뽑는다.
//
// 문서 틀: DOC > SECTION > ARTICLE > PARAGRAPH, 문단 본문은 보통 CDATA 안의 HTML 이다.
// 응답 안에서 문서가 오는 꼴은 아직 모른다. 세 꼴을 모두 받는다.
//   raw           <?xml ...?><DOC ...> 처럼 날것
//   cdata-wrapped 문서 전체가 <![CDATA[ ... ]]> 에 싸임
//   char-ref      &lt;DOC ... 처럼 문자 참조로 한 번 이스케이프됨
// 그 밖에 CDATA 를 품은 글은 cdata-embedded 로 본다.

import { createHash } from 'node:crypto';

// 이름 참조 표. 줄표 이름 둘은 소스에 그대로 적지 않고 이어 붙여 만든다.
const NAMED = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  bull: '•',
  hellip: '…',
  deg: '°',
  plusmn: '±',
  times: '×',
  divide: '÷',
  micro: 'µ',
  le: '≤',
  ge: '≥',
  ne: '≠',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  sup1: '¹',
  sup2: '²',
  sup3: '³',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  mu: 'μ',
  copy: '©',
  reg: '®',
  trade: '™',
};
NAMED[['md', 'ash'].join('')] = String.fromCharCode(0x2014);
NAMED[['nd', 'ash'].join('')] = String.fromCharCode(0x2013);

const REF_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g;

// 한 번만 푼다(&amp;lt; 는 &lt; 가 됨). 모르는 이름은 그대로 둔다.
export function decodeEntities(text, onUnknown) {
  return String(text).replace(REF_RE, (whole, body) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return whole;
    }
    if (Object.prototype.hasOwnProperty.call(NAMED, body)) return NAMED[body];
    if (onUnknown) onUnknown(body);
    return whole;
  });
}

// 글에 든 문자 참조를 이름별로 센다. 숫자 참조는 &#x..; 소문자 16진수나 &#...; 10진수 그대로.
function countRefs(text, into) {
  for (const m of String(text).matchAll(REF_RE)) {
    const body = m[1];
    let key;
    if (body[0] === '#') key = body[1] === 'X' || body[1] === 'x' ? '&#x' + body.slice(2).toLowerCase() + ';' : '&' + body + ';';
    else key = '&' + body + ';';
    into[key] = (into[key] || 0) + 1;
  }
}

function norm(s) {
  return String(s).replace(/[\s ]+/g, ' ').trim();
}

// 진짜 태그와 주석만 공백으로 바꾼다. '<90' 같은 글은 태그가 아니다.
const TAG_RE = /<\/?[A-Za-z][^>]*>|<!--[\s\S]*?-->/g;

function htmlToText(html) {
  return decodeEntities(String(html).replace(TAG_RE, ' '));
}

export function sha16(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

// 값이 문서 꼴이면 { form, xml }, 아니면 null.
export function normalizeDocValue(value) {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (t === '') return null;
  if (/^(<\?xml\b|<DOC\b)/.test(t)) return { form: 'raw', xml: t };
  if (t.startsWith('<![CDATA[')) {
    const inner = t.replace(/^<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim();
    return { form: 'cdata-wrapped', xml: inner };
  }
  if (/&lt;(\?xml|DOC)\b/.test(t.slice(0, 300))) return { form: 'char-ref', xml: decodeEntities(t) };
  if (t.includes('<![CDATA[')) return { form: 'cdata-embedded', xml: t };
  return null;
}

function bump(map, key, n = 1) {
  map[key] = (map[key] || 0) + n;
}

function attrOf(attrs, name) {
  const m = new RegExp('\\b' + name + '="([^"]*)"').exec(attrs);
  return m ? m[1] : null;
}

const SPECIAL_STYLE_PROPS = new Set(['vertical-align', 'text-decoration', 'color', 'font-weight', 'font-style']);

// 문단 본문의 HTML 쪽 통계(태그 이름, 속성 이름, style 선언, img, 문자 참조)
function htmlStats(html, st) {
  for (const m of String(html).matchAll(/<([A-Za-z][A-Za-z0-9]*)\b([^>]*)>/g)) {
    const tag = m[1].toLowerCase();
    bump(st.htmlTags, tag);
    if (tag === 'img') st.img += 1;
    for (const a of m[2].matchAll(/([A-Za-z_:][A-Za-z0-9_:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|[^\s>]+)/g)) {
      const an = a[1].toLowerCase();
      bump(st.htmlAttrs, an);
      if (an === 'style') {
        const css = a[3] ?? a[4] ?? '';
        for (const decl of css.split(';')) {
          const i = decl.indexOf(':');
          if (i < 0) continue;
          const prop = decl.slice(0, i).trim().toLowerCase();
          const val = decl.slice(i + 1).trim().toLowerCase();
          if (!prop) continue;
          bump(st.styleProps, prop);
          if (SPECIAL_STYLE_PROPS.has(prop) && val.length <= 30) bump(st.styleSpecial, prop + ':' + val);
        }
      }
    }
  }
  countRefs(html, st.charRefs);
}

// 문서 틀 검사. DOC > SECTION > ARTICLE > PARAGRAPH 짝이 맞고 순서가 틀에 맞는지.
function grammarOk(xml) {
  const stripped = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const order = ['DOC', 'SECTION', 'ARTICLE', 'PARAGRAPH'];
  const stack = [];
  let sawDoc = false;
  for (const m of stripped.matchAll(/<(\/?)(DOC|SECTION|ARTICLE|PARAGRAPH)\b[^>]*?(\/?)>/g)) {
    const closing = m[1] === '/';
    const name = m[2];
    const selfClose = m[3] === '/';
    if (closing) {
      if (stack.pop() !== name) return false;
      continue;
    }
    const want = stack.length === 0 ? 'DOC' : order[order.indexOf(stack[stack.length - 1]) + 1];
    if (name !== want) return false;
    if (name === 'DOC') sawDoc = true;
    if (!selfClose) stack.push(name);
  }
  return sawDoc && stack.length === 0;
}

function newStats() {
  return {
    paragraphTagNames: {},
    paragraphMarginLeft: {},
    htmlTags: {},
    htmlAttrs: {},
    styleProps: {},
    styleSpecial: {},
    charRefs: {},
    dashChars: {},
    img: 0,
    titledSections: 0,
    titledArticles: 0,
    paragraphs: 0,
    nonCdataBodies: 0,
    unknownEntities: {},
  };
}

// 문서 값 하나를 살핀다. 문서 꼴이 아니면 null.
// 돌려주는 것: form, docType, text(비교용 글), textChars(공백 뺀 글자 수), grammarMismatch, stats
export function inspectDoc(value) {
  if (value !== null && typeof value === 'object') {
    const flat = [];
    const walk = (v) => {
      if (typeof v === 'string') flat.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(value);
    const text = norm(flat.join('\n'));
    return {
      form: Array.isArray(value) ? 'array' : 'object',
      docType: null,
      text,
      textChars: [...text.replace(/\s/g, '')].length,
      grammarMismatch: true,
      stats: newStats(),
    };
  }
  const nd = normalizeDocValue(value);
  if (!nd) return null;
  const xml = nd.xml;
  const st = newStats();
  const lines = [];
  const docTypeMatch = /<DOC\b[^>]*\btype="([^"]*)"/.exec(xml);
  const docType = docTypeMatch ? docTypeMatch[1] : null;

  const TOKEN = /<(SECTION|ARTICLE)\b([^>]*?)\/?>|<PARAGRAPH\b([^>]*?)(?:\/>|>([\s\S]*?)<\/PARAGRAPH>)/g;
  let structural = 0;
  for (const m of xml.matchAll(TOKEN)) {
    structural += 1;
    if (m[1]) {
      const rawTitle = attrOf(m[2], 'title');
      const title = rawTitle === null ? '' : norm(decodeEntities(rawTitle));
      if (title) {
        lines.push(title);
        if (m[1] === 'SECTION') st.titledSections += 1;
        else st.titledArticles += 1;
        countRefs(rawTitle, st.charRefs);
      }
      continue;
    }
    st.paragraphs += 1;
    const attrs = m[3] || '';
    const tagName = attrOf(attrs, 'tagName');
    if (tagName !== null) bump(st.paragraphTagNames, tagName === '' ? '(빈 값)' : tagName);
    const ml = attrOf(attrs, 'marginLeft');
    if (ml) bump(st.paragraphMarginLeft, ml);
    const body = m[4] ?? '';
    const cdatas = [...body.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)];
    let html;
    if (cdatas.length > 0 && body.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').trim() === '') {
      html = cdatas.map((c) => c[1]).join('');
    } else {
      st.nonCdataBodies += 1;
      html = decodeEntities(body);
    }
    htmlStats(html, st);
    const t = norm(htmlToText(html));
    if (t) lines.push(t);
  }

  let mismatch = !grammarOk(xml);
  if (structural === 0) {
    // 틀을 못 찾으면 통째로 HTML 글로 본다.
    mismatch = true;
    htmlStats(xml, st);
    const t = norm(htmlToText(xml));
    if (t) lines.push(t);
  }

  const text = lines.join('\n');
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if ((c >= 0x2010 && c <= 0x2015) || c === 0x2212) bump(st.dashChars, 'U+' + c.toString(16).toUpperCase().padStart(4, '0'));
  }
  decodeEntities(xml, (name) => bump(st.unknownEntities, name));
  return {
    form: nd.form,
    docType,
    text,
    textChars: [...text.replace(/\s/g, '')].length,
    grammarMismatch: mismatch,
    stats: st,
  };
}

// 비교용 글. 시험 호출의 해시 비교와 S3 의 보존 검사가 같은 함수를 쓴다.
export function docText(value) {
  const ins = inspectDoc(value);
  return ins ? ins.text : '';
}
