// 열쇠 가리기. 시험 호출이 어떤 글을 찍거나 파일로 쓰기 전에 꼭 거친다.
//
// 열쇠는 주소에 실릴 때 바뀐 꼴(퍼센트 인코딩, 공백이 + 가 되는 꼴 등)로도 나타날 수 있으므로
// 그대로의 값과 바뀐 꼴을 모두 가린다. 바뀐 꼴은 GitHub 가 자동으로 가려 주지 않는다.

const REPLACEMENT = '[KEY]';
const MIN_SECRET_LEN = 8;

function xmlEscape(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 비밀 값 하나가 글에 나타날 수 있는 꼴을 모두 만든다(긴 것부터).
export function maskForms(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return [];
  const set = new Set();
  const add = (s) => {
    if (typeof s === 'string' && s.length > 0) set.add(s);
  };
  add(secret);
  const enc = encodeURIComponent(secret);
  add(enc);
  add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  add(new URLSearchParams({ k: secret }).toString().slice(2));
  add(JSON.stringify(secret).slice(1, -1));
  add(xmlEscape(secret));
  return [...set].sort((a, b) => b.length - a.length);
}

// secrets: 비밀 값 목록(빈 값은 무시). 너무 짧은 값은 가리면 글이 망가지므로 설정 검사에서 막는다.
export function createScrubber(secrets) {
  const forms = [];
  for (const s of secrets) {
    for (const f of maskForms(s)) if (!forms.includes(f)) forms.push(f);
  }
  forms.sort((a, b) => b.length - a.length);

  function scrub(text) {
    let out = String(text);
    for (const f of forms) {
      if (out.includes(f)) out = out.split(f).join(REPLACEMENT);
    }
    out = out.replace(/serviceKey=[^&\s"'<>)\]]*/gi, 'serviceKey=' + REPLACEMENT);
    out = out.replace(/(x-relay-secret["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi, '$1' + REPLACEMENT);
    return out;
  }

  function contains(text) {
    const s = String(text);
    for (const f of forms) if (s.includes(f)) return true;
    return false;
  }

  return { forms, scrub, contains };
}

// GitHub Actions 에게 이 값들을 로그에서 가리라고 알리는 줄. 줄바꿈이 든 값은 넣을 수 없다.
export function addMaskLines(forms) {
  return forms.filter((f) => !/[\r\n]/.test(f)).map((f) => '::add-mask::' + f);
}

export { REPLACEMENT, MIN_SECRET_LEN };
