// 수집본(mfds-raw.json.gz)을 GitHub 릴리스에 올리고 build.yml 을 호출한다. 홈 노트북 새벽 배치용.
// Node 24 의 fetch 만 쓴다(gh 설치 불필요). 토큰은 환경 변수 GITHUB_PAT 로만 받고 출력하지 않는다.
//
// 사용: node scripts/publish-mfds.mjs <수집본 경로> [--tag <태그>] [--ref <브랜치>] [--no-dispatch] [--dry-run]
//   태그 기본값 mfds-data, 브랜치 기본값 main. 시험은 --tag mfds-data-test --ref <브랜치> 로 하고,
//   그러면 호출되는 빌드도 그 태그를 받는다. 배포 단계는 main 에서만 도므로 시험은 운영에 닿지 않는다.
import fs from 'node:fs';

const REPO = process.env.MEDIKR_REPO || 'kkwsi1010/medikr';
const ASSET = 'mfds-raw.json.gz';
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--tag' && args[i - 1] !== '--ref');
const tag = val('--tag') || 'mfds-data';
const ref = val('--ref') || 'main';
const dryRun = flag('--dry-run');

if (!file || !fs.existsSync(file)) { console.error(`[publish] 수집본 파일이 없다: ${file}`); process.exit(2); }
const PAT = process.env.GITHUB_PAT;
if (!PAT && !dryRun) { console.error('[publish] GITHUB_PAT 가 없다. ~/.secrets/medikr.env 를 확인하라.'); process.exit(2); }

const body = fs.readFileSync(file);
console.log(`[publish] ${file} (${(body.length / 1024 / 1024).toFixed(1)}MB) 를 ${REPO} 릴리스 ${tag} 에 올린다${dryRun ? ' (dry-run)' : ''}`);
if (dryRun) process.exit(0);

async function api(method, url, { json, buf, type } = {}) {
  const headers = {
    Authorization: `Bearer ${PAT}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'medikr-laptop-batch',
  };
  let payload;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(json); }
  if (buf) { headers['Content-Type'] = type; headers['Content-Length'] = String(buf.length); payload = buf; }
  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: res.status, ok: res.ok, data };
}
// 오류는 상태 코드와 message 만 출력한다. 요청 헤더(토큰)는 어디에도 출력하지 않는다.
const fail = (what, r) => { console.error(`[publish] 실패: ${what} (HTTP ${r.status}) ${r.data?.message ?? ''}`); process.exit(1); };

const base = `https://api.github.com/repos/${REPO}`;
let rel = await api('GET', `${base}/releases/tags/${encodeURIComponent(tag)}`);
if (rel.status === 404) {
  rel = await api('POST', `${base}/releases`, { json: {
    tag_name: tag, target_commitish: 'main', name: `식약처 수집본 (${tag})`, prerelease: true,
    body: '홈 노트북이 새벽마다 data.go.kr 에서 받아 올리는 공개 데이터 묶음. 매번 파일을 교체한다.',
  } });
  if (!rel.ok) fail('릴리스 만들기', rel);
  console.log(`[publish] 릴리스 ${tag} 를 새로 만들었다`);
} else if (!rel.ok) {
  fail('릴리스 조회', rel);
}
const release = rel.data;

// 같은 이름 파일이 있으면 지우고 올린다. 사이에 몇 초 파일이 없으며, 그때 빌드가 돌면 직전 색인으로 간다.
for (const a of release.assets ?? []) {
  if (a.name === ASSET) {
    const d = await api('DELETE', `${base}/releases/assets/${a.id}`);
    if (!d.ok) fail('옛 파일 삭제', d);
  }
}
const up = await api('POST', `https://uploads.github.com/repos/${REPO}/releases/${release.id}/assets?name=${ASSET}`, { buf: body, type: 'application/gzip' });
if (!up.ok) fail('파일 올리기', up);

const chk = await api('GET', `${base}/releases/${release.id}`);
const asset = chk.data?.assets?.find((a) => a.name === ASSET);
if (!asset || asset.state !== 'uploaded' || asset.size !== body.length) {
  console.error(`[publish] 실패: 올린 파일 확인이 맞지 않는다 (state=${asset?.state}, size=${asset?.size}, 기대 ${body.length})`);
  process.exit(1);
}
console.log(`[publish] 올림 확인: ${asset.size} B, state=${asset.state}`);

if (flag('--no-dispatch')) { console.log('[publish] --no-dispatch 라서 빌드는 부르지 않는다'); process.exit(0); }
const dsp = await api('POST', `${base}/actions/workflows/build.yml/dispatches`, { json: { ref, inputs: { data_tag: tag } } });
if (dsp.status !== 204) fail('빌드 호출', dsp);
console.log(`[publish] build.yml 호출함 (ref=${ref}, data_tag=${tag})`);
