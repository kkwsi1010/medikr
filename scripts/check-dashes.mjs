// 줄표 검사: 긴 줄표와 짧은 줄표(U+2012~U+2015)가 소스에 남아 있는지 본다.
// 쓰는 법: node scripts/check-dashes.mjs [파일 ...]
//   파일을 주면 그 파일만 본다. 주지 않으면 git 이 추적하는 파일 전체를 본다(git 이 없으면 폴더를 직접 훑는다).
// 1건이라도 있으면 종료 코드 1. 빌드에는 걸지 않는다(합치기 전에 손으로 돌린다).
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = 'scripts/check-dashes.mjs';

// 줄표를 그대로 두는 파일. 매 빌드가 운영 D1 에 다시 실행하는 파일이라 고치지 않는다.
const ALLOW = new Set(['migrations/0001_visits.sql', 'migrations/0002_drug_cache.sql']);

const SKIP_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.pdf', '.zip'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.astro', '.git', 'npm-cache']);

// 빌드 때 식약처 자료로 다시 쓰이는 파일은 여기서 보지 않는다(원문 줄표는 변환 단계가 맡는다).
function isGenerated(p) {
  return p.startsWith('src/data/') || (p.startsWith('public/sitemap') && p.endsWith('.xml')) || p.startsWith('migrations/seed-');
}

function listFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\0').filter(Boolean);
  } catch {
    const acc = [];
    const walk = (rel) => {
      for (const e of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(r); } else acc.push(r);
      }
    };
    walk('');
    return acc;
  }
}

// 글자 꼴과 이름 꼴. 마지막 둘(소스 안 이스케이프)은 이 스크립트 자신에게는 적용하지 않는다.
const BS = String.fromCharCode(92);
const RULES = [
  { re: /[\u2012-\u2015]/g, label: (m) => 'U+' + m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0'), self: true },
  { re: /&[mn]dash/gi, label: (m) => m[0], self: true },
  { re: /&#(?:821[0-3]|x201[2-5])/gi, label: (m) => m[0], self: true },
  { re: new RegExp(BS + BS + 'u201[2-5]', 'gi'), label: (m) => m[0], self: false },
  { re: new RegExp(BS + BS + '201[2-5]', 'g'), label: (m) => m[0], self: false },
];

function show(line) {
  return line.slice(0, 80).replace(/[\u2012-\u2015]/g, (c) => '<U+' + c.codePointAt(0).toString(16).toUpperCase() + '>');
}

const args = process.argv.slice(2);
const files = args.length ? args : listFiles();
let total = 0;
for (const f of files) {
  const norm = f.split(BS).join('/');
  if (!args.length) {
    if (ALLOW.has(norm) || isGenerated(norm) || SKIP_EXT.some((x) => norm.toLowerCase().endsWith(x))) continue;
  }
  let text;
  try { text = readFileSync(args.length ? resolve(f) : join(ROOT, f), 'utf8'); } catch (e) {
    if (args.length) { console.error('읽을 수 없음: ' + f + ' (' + e.code + ')'); process.exit(2); }
    continue;
  }
  const isSelf = norm === SELF || norm.endsWith('/' + SELF);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    for (const r of RULES) {
      if (isSelf && !r.self) continue;
      r.re.lastIndex = 0;
      let m;
      while ((m = r.re.exec(line)) !== null) {
        total++;
        console.log(norm + ':' + (i + 1) + ':' + (m.index + 1) + ' ' + r.label(m) + '  ' + show(line));
      }
    }
  }
}
console.log('합계 ' + total + '건');
process.exit(total > 0 ? 1 : 0);
