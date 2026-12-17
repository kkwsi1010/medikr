// 빌드 전 색인 생성: 5만 약 데이터를 prefetchAll() 로 가져와서 정적 JSON 색인 생성
// SSR 시 약 페이지가 식약처 API 1건만 호출하면서도 같은 성분/분류/제약사 추천 유지
import fs from 'node:fs';
import path from 'node:path';

// scripts 디렉터리에서 실행되므로 .. 으로 src/lib/mfds 임포트
import { fetchAll, type EasyDrug, type PillIdent, type DrugPermit } from '../src/lib/mfds.ts';
import { readBundle, permitFieldProblems } from './lib/raw-bundle.ts';

const OUT_DIR = path.join(process.cwd(), 'src', 'data');
fs.mkdirSync(OUT_DIR, { recursive: true });

console.log('[build-index] 식약처 5만 약 색인 생성 시작...');
const t0 = Date.now();

// 5만 약 전체 fetch (병렬 8 concurrent → 약 3분)
//
// 짧은 장애로 매일 빌드가 통째로 죽지 않도록, 규모 미달이면 몇 분 쉬고 통째로 다시 수집한다.
// (2026-08-18 06:20 KST 사고: apis.data.go.kr 연결이 2분 넘게 안 돼 3개 서비스 전부
//  'fetch failed'. mfds 재시도 창이 3초뿐이라 1차와 자동재실행이 같은 장애 구간에 걸려 죽었다.)
// 재수집으로도 못 채우면 아래 '빈 데이터 배포 차단' 게이트가 빌드를 종료시킨다.
const MIN_SIZE = { permits: 20000, drugs: 2000, pills: 10000 };
const RECOLLECT_WAIT_MS = [2 * 60_000, 5 * 60_000];

// data.go.kr 이 GitHub 러너 IP 를 막아서 수집은 Cloudflare 중계(/api/mfds-relay)를 거친다.
// 두 값이 없으면(로컬 실행 등) 예전처럼 data.go.kr 로 직접 간다.
const RELAY_URL = process.env.MFDS_RELAY_URL || undefined;
const RELAY_HEADERS = RELAY_URL && process.env.MFDS_RELAY_SECRET
  ? { 'x-relay-secret': process.env.MFDS_RELAY_SECRET }
  : undefined;

// 홈 노트북 새벽 배치가 올린 수집본(mfds-raw.json.gz)을 읽는 모드. 워크플로우가 MFDS_RAW_FILE 을 넣는다.
// 이 모드에서는 data.go.kr 도 중계도 부르지 않는다. 파일이 없거나 깨졌으면 빈 데이터로 보고,
// 재수집 대기 없이 곧바로 직전 색인 재사용 경로로 간다(러너에서 data.go.kr 은 막혀 있어 기다려도 소용없다).
const RAW_FILE = process.env.MFDS_RAW_FILE || undefined;
let rawAt: string | undefined;
console.log(`  수집 경로: ${RAW_FILE ? `노트북 수집본 ${RAW_FILE}` : RELAY_URL ? `Cloudflare 중계 ${RELAY_URL}` : 'data.go.kr 직접'}`);

async function collect() {
  if (RAW_FILE) {
    const b = readBundle(RAW_FILE);
    if ('error' in b) {
      console.warn(`[build-index] 수집본을 쓸 수 없다: ${b.error}`);
      return { drugs: [] as EasyDrug[], pills: [] as PillIdent[], permits: [] as DrugPermit[] };
    }
    rawAt = b.at;
    console.log(`  수집본 수집 시각 ${b.at}`);
    console.log(`  e약은요 ${b.drugs.length}, 낱알 ${b.pills.length}, 허가 ${b.permits.length}`);
    return { drugs: b.drugs, pills: b.pills, permits: b.permits };
  }
  const [drugs, pills, permits] = await Promise.all([
    fetchAll<EasyDrug>('DrbEasyDrugInfoService', 'getDrbEasyDrugList', {}, 500, RELAY_URL, RELAY_HEADERS),
    fetchAll<PillIdent>('MdcinGrnIdntfcInfoService03', 'getMdcinGrnIdntfcInfoList03', {}, 500, RELAY_URL, RELAY_HEADERS),
    fetchAll<DrugPermit>('DrugPrdtPrmsnInfoService08', 'getDrugPrdtPrmsnInq08', {}, 600, RELAY_URL, RELAY_HEADERS),
  ]);
  console.log(`  e약은요 ${drugs.length}, 낱알 ${pills.length}, 허가 ${permits.length}`);
  return { drugs, pills, permits };
}

function isShort(c: Awaited<ReturnType<typeof collect>>): boolean {
  return (
    c.permits.length < MIN_SIZE.permits ||
    c.drugs.length < MIN_SIZE.drugs ||
    c.pills.length < MIN_SIZE.pills
  );
}

// 워크플로우의 actions/cache 가 빌드 전에 직전 성공 색인을 복원해 둔다.
// 그것이 쓸 만한지 본다. 약 수가 기준 이상이고 D1 seed, sitemap, 샘플까지
// 갖춰져 있어야 그대로 배포해도 사이트가 멀쩡하다.
function snapshotDrugCount(): number {
  try {
    const raw = fs.readFileSync(path.join(OUT_DIR, 'drug-names.json'), 'utf-8');
    return Object.keys(JSON.parse(raw) as Record<string, string>).length;
  } catch {
    return 0;
  }
}
function hasUsableSnapshot(): boolean {
  const required = [
    path.join(process.cwd(), 'migrations', 'seed-drugs.sql'),
    path.join(process.cwd(), 'public', 'sitemap.xml'),
    path.join(OUT_DIR, 'prefetch-sample.json'),
    path.join(OUT_DIR, 'drug-index.json'),
  ];
  if (required.some((f) => !fs.existsSync(f))) return false;
  return snapshotDrugCount() >= MIN_SIZE.permits;
}

// 스냅샷 재사용이 장애를 가리는 동안 데이터가 얼마나 묵었는지 추적한다.
// 2026-09-14 발견: 러너 차단으로 이틀 넘게 수집이 실패했는데 스냅샷 덕에 빌드가
// 전부 초록불이라 복구·자동수정·이슈 어느 것도 돌지 않았다. 몇 주가 묵어도 모를 구조였다.
// 여기서는 판정만 GITHUB_OUTPUT 으로 내보내고, 워크플로우 마지막 스텝이 잡을 실패시킨다.
// 배포를 막지 않고 알림만 되살리려는 것이다. 묵은 데이터라도 서비스는 계속하는 편이 낫다.
const STALE_AFTER_HOURS = 72;
const COLLECTED_AT = path.join(OUT_DIR, 'collected-at.json');

function snapshotAgeHours(): number | null {
  try {
    const { at } = JSON.parse(fs.readFileSync(COLLECTED_AT, 'utf-8')) as { at: string };
    const ms = Date.now() - Date.parse(at);
    return Number.isFinite(ms) ? ms / 3_600_000 : null;
  } catch {
    return null;
  }
}

function reportIndexStatus(stale: boolean, detail: string): void {
  const out = process.env.GITHUB_OUTPUT;
  if (out) fs.appendFileSync(out, `index_stale=${stale ? 1 : 0}\nindex_detail=${detail}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) fs.appendFileSync(summary, `### 식약처 색인\n${detail}\n`);
}

let collected = await collect();
// 수집본 모드에서는 다시 읽어도 같은 파일이라 기다릴 이유가 없다.
for (const waitMs of RAW_FILE ? [] : RECOLLECT_WAIT_MS) {
  if (!isShort(collected)) break;
  console.warn(`[build-index] 수집 부족. ${waitMs / 60_000}분 뒤 재수집`);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  collected = await collect();
}

// 수집이 끝내 실패했는데 직전 성공 색인이 남아 있으면 그것으로 배포한다.
// 식약처 API 는 GitHub 러너에서 간헐적으로 막힌다 (2026-08-18 약 2분,
// 09-08 약 18분, 09-09 60분 이상). 허가 목록은 하루 이틀 묵어도 되는
// 데이터라, 배포를 통째로 멈추는 것보다 어제 색인으로 내보내는 편이 낫다.
// 빈 데이터를 막는다는 원래 목적은 그대로다. 스냅샷이 없거나 규모 미달이면
// 아래 '빈 데이터 배포 차단' 게이트가 그대로 빌드를 죽인다.
if (isShort(collected) && hasUsableSnapshot()) {
  const age = snapshotAgeHours();
  // 수집 시각 기록이 없는 스냅샷은 이 기능 이전 것이라 나이를 모른다. 모르면 묵은 것으로 본다.
  // 여기서 빌드를 죽이지 않으므로 배포(와 중계 엔드포인트 반영)는 막히지 않는다.
  const stale = age === null || age > STALE_AFTER_HOURS;
  const ageText = age === null ? '수집 시각 기록 없음' : `${Math.floor(age)}시간 전 수집`;
  console.warn('[build-index] 수집 실패. 직전 성공 색인을 그대로 사용한다.');
  console.warn(`  색인 약 ${snapshotDrugCount()} 종, ${ageText}. 재생성 없이 astro build 로 넘어간다.`);
  if (stale) console.warn(`  ${STALE_AFTER_HOURS}시간 기준을 넘었다. 배포는 하되 잡은 마지막에 실패 처리된다.`);
  reportIndexStatus(stale, `수집 실패, 직전 색인 재사용 (${ageText})`);
  process.exit(0);
}

const { drugs, pills, permits } = collected;

// ─── 빈 데이터 배포 차단 ──────────────────────────────────
// 식약처 API 가 실패해도 fetchAll 은 빈 배열을 돌려주므로 빌드가 그냥 통과한다.
// 그대로 두면 (1) sitemap 이 43,229 → 0 으로 덮이고 (2) D1 seed 가 기존 행을
// NULL 로 INSERT OR REPLACE 해서 멀쩡한 캐시까지 망가진다. (2026-08 실제 사고)
// → 데이터가 정상 규모가 아니면 여기서 빌드를 죽여 배포 자체를 막는다.
{
  const MIN = { permits: 20000, drugs: 2000, pills: 10000 };
  const actual = { permits: permits.length, drugs: drugs.length, pills: pills.length };
  const short = (Object.keys(MIN) as Array<keyof typeof MIN>).filter((k) => actual[k] < MIN[k]);
  if (short.length > 0) {
    console.error('[build-index] 중단: 식약처 데이터가 정상 규모가 아닙니다.');
    for (const k of short) console.error(`  ${k}: ${actual[k]} (최소 ${MIN[k]})`);
    console.error('  위 [mfds] FAIL 로그에서 원인(키 만료/트래픽 초과 등)을 확인하세요.');
    console.error('  이대로 배포하면 사이트맵과 D1 캐시가 빈 값으로 덮어써집니다.');
    process.exit(1);
  }
}

// ─── 항목 이름 변경 감지 ──────────────────────────────────
// 위 게이트는 건수만 본다. 서비스 버전을 올리면서(07 에서 08) 항목 이름이 바뀌어도 건수는
// 정상이라, ITEM_SEQ 를 못 읽어 drugNames 가 e약은요 4천 건으로 줄고 사이트맵 약 4만 URL 이
// 빠진 채 초록불로 배포된다(2026-08 사고와 같은 종류). 이름이 바뀌면 건수가 아니라
// '채워진 행 수'가 0 으로 떨어지므로 그것을 본다. 판정은 scripts/lib/raw-bundle.ts 에 있고
// 노트북 수집기(collect-mfds.ts)도 올리기 전에 같은 점검을 한다.
{
  const bad = permitFieldProblems(permits);
  if (bad.length > 0) {
    console.error('[build-index] 중단: 허가 응답의 항목 이름이 기대와 다릅니다.');
    for (const b of bad) console.error(`  ${b}`);
    console.error('  이대로 배포하면 사이트맵과 D1 캐시가 비거나 NULL 로 덮어써집니다.');
    process.exit(1);
  }
}

// 진단: 받은 permits 의 ITEM_PERMIT_DATE 분포 (최근 누락 여부 확인)
{
  const dates = permits.map((p) => p.ITEM_PERMIT_DATE ?? '').filter(Boolean).sort();
  const max = dates[dates.length - 1];
  const min = dates[0];
  const after2026 = dates.filter((d) => d >= '20260101').length;
  const after2025h2 = dates.filter((d) => d >= '20250701').length;
  console.log(`  [permits diag] date ${min}~${max} / 2025-07+:${after2025h2} / 2026+:${after2026}`);
}

const drugMap = new Map(drugs.map((d) => [d.itemSeq, d]));
const pillMap = new Map(pills.map((p) => [p.ITEM_SEQ, p]));
const permitMap = new Map(permits.map((p) => [p.ITEM_SEQ, p]));

// 색인 1: itemSeq → itemName. 허가(43,247) + e약은요(4,754) 통합.
// ★ 식약처 허가 API 는 단건 조회가 안 됨(item_seq 필터 무시, 목록 첫 100건 반환).
//   → e약은요 없는 permit-only 약(최근 허가 대부분)은 단건 API 로 못 가져옴.
//   → 이 색인이 drug 페이지의 valid 게이트 + 이름 fallback 역할을 한다.
const drugNames: Record<string, string> = {};
for (const p of permits) if (p.ITEM_SEQ && p.ITEM_NAME) drugNames[p.ITEM_SEQ] = p.ITEM_NAME;
for (const d of drugs) drugNames[d.itemSeq] = d.itemName; // e약은요 이름 우선

// 색인 1b: permit-only 약 상세 (drug 페이지가 e약은요 없을 때 표시)
// e약은요 없는 약도 업체/허가일/성분/구분/허가번호 표시 → thin content 방지
const permitMeta: Record<string, { e: string; d: string; i: string; s: string; t: string; no: string }> = {};
for (const p of permits) {
  if (!p.ITEM_SEQ) continue;
  permitMeta[p.ITEM_SEQ] = {
    e: p.ENTP_NAME ?? '',
    d: p.ITEM_PERMIT_DATE ?? '',
    i: p.ITEM_INGR_NAME ?? '',
    s: p.SPCLTY_PBLC ?? '',
    t: p.PRDUCT_TYPE ?? '',
    no: p.PRDUCT_PRMISN_NO ?? '',
  };
}

// 색인 2: ingredient → itemSeq[]  (허가 전체 기준, 관련약 풍부)
const ingredientIdx: Record<string, string[]> = {};
// 색인 3: class → itemSeq[]  (낱알 기준)
const classIdx: Record<string, string[]> = {};
// 색인 4: entp → itemSeq[]  (허가 전체 기준)
const entpIdx: Record<string, string[]> = {};
// 색인 5: 검색용 모든 약 [seq, name, entp]  (허가 전체)
const searchIdx: Array<[string, string, string]> = [];
// 색인 6: 인기 약 itemSeq (prerender 대상 후보)
const popularSeq: string[] = [];

// 관련약 색인은 각 키당 최대 12개만 (색인 파일 크기 폭증 방지, drug 페이지는 5개만 표시)
const CAP = 12;
for (const p of permits) {
  if (!p.ITEM_SEQ) continue;
  if (p.ITEM_INGR_NAME) {
    for (const ing of p.ITEM_INGR_NAME.split('/').map((s) => s.trim()).filter(Boolean)) {
      const arr = (ingredientIdx[ing] ??= []);
      if (arr.length < CAP) arr.push(p.ITEM_SEQ);
    }
  }
  if (p.ENTP_NAME) {
    const arr = (entpIdx[p.ENTP_NAME] ??= []);
    if (arr.length < CAP) arr.push(p.ITEM_SEQ);
  }
  searchIdx.push([p.ITEM_SEQ, p.ITEM_NAME, p.ENTP_NAME ?? '']);
}
for (const pill of pills) {
  if (!pill.ITEM_SEQ || !pill.CLASS_NAME) continue;
  const arr = (classIdx[pill.CLASS_NAME] ??= []);
  if (arr.length < CAP) arr.push(pill.ITEM_SEQ);
}

// 인기 약 정의: ITEM_PERMIT_DATE 내림차순 정렬 top 2000
const sortedByDate = [...permits].sort((a, b) =>
  (b.ITEM_PERMIT_DATE ?? '').localeCompare(a.ITEM_PERMIT_DATE ?? '')
);
for (const p of sortedByDate.slice(0, 2000)) popularSeq.push(p.ITEM_SEQ);

// 최근 허가 약 (홈 페이지 "최근 허가 의약품" 섹션용)
// e약은요 없는 약도 포함 (drug page 가 permit fallback 으로 표시)
type RecentPermit = { seq: string; name: string; entp: string; date: string };
const recentPermits: RecentPermit[] = [];
for (const p of sortedByDate) {
  if (recentPermits.length >= 100) break;
  const name = drugNames[p.ITEM_SEQ] ?? p.ITEM_NAME;
  if (!name) continue; // permit 자체에 이름이 없으면 skip
  recentPermits.push({
    seq: p.ITEM_SEQ,
    name,
    entp: p.ENTP_NAME ?? '',
    date: p.ITEM_PERMIT_DATE ?? '',
  });
}
fs.writeFileSync(path.join(OUT_DIR, 'recent-permits.json'), JSON.stringify(recentPermits));

// 색인 저장
fs.writeFileSync(path.join(OUT_DIR, 'drug-names.json'), JSON.stringify(drugNames));
fs.writeFileSync(path.join(OUT_DIR, 'permit-meta.json'), JSON.stringify(permitMeta));
fs.writeFileSync(path.join(OUT_DIR, 'ingredient-idx.json'), JSON.stringify(ingredientIdx));
fs.writeFileSync(path.join(OUT_DIR, 'class-idx.json'), JSON.stringify(classIdx));
fs.writeFileSync(path.join(OUT_DIR, 'entp-idx.json'), JSON.stringify(entpIdx));
fs.writeFileSync(path.join(OUT_DIR, 'search-idx.json'), JSON.stringify(searchIdx));
fs.writeFileSync(path.join(OUT_DIR, 'popular-seq.json'), JSON.stringify(popularSeq));

// 홈, 검색, RSS 가 쓰는 500 약 샘플.
// 예전에는 이 세 페이지가 빌드 중에 prefetchAll() 로 식약처 API 를 다시 불렀다.
// 그러면 API 가 죽은 날 검색 페이지가 빈 목록으로 배포된다. 직전 색인을
// 재사용하는 의미가 없어지므로 여기서 파일로 떨궈 빌드가 API 에 의존하지 않게 한다.
// 내용과 순서는 prefetchAll() 이 주던 것과 같다 (e약은요 앞에서 500개).
const prefetchSample = drugs.slice(0, 500).map((d) => ({
  seq: d.itemSeq,
  name: d.itemName,
  entp: d.entpName,
  ingr: permitMap.get(d.itemSeq)?.ITEM_INGR_NAME ?? '',
  date: permitMap.get(d.itemSeq)?.ITEM_PERMIT_DATE ?? '',
  efcy: (d.efcyQesitm ?? '').slice(0, 300),
}));
fs.writeFileSync(path.join(OUT_DIR, 'prefetch-sample.json'), JSON.stringify(prefetchSample));

// 헤더 검색 자동완성용 e약은요 전체 목록.
// /api/drug-index.json 은 output:'static' 이라 빌드 때 구워진다. 예전에는 그
// 엔드포인트가 prefetchAll() 을 불렀는데, API 가 죽은 날 빈 배열이 구워져서
// 모든 페이지의 헤더 검색이 조용히 죽는다. 여기서 파일로 떨군다.
const drugIndex = drugs.map((d) => ({ s: d.itemSeq, n: d.itemName, e: d.entpName }));
fs.writeFileSync(path.join(OUT_DIR, 'drug-index.json'), JSON.stringify(drugIndex));

// 스냅샷 나이 판정의 기준점. 다른 색인 파일과 같은 자리에서 써야 중간에 죽었을 때
// '새 시각 + 옛 데이터' 조합이 캐시에 남지 않는다.
// 수집본 모드에서는 '지금'이 아니라 수집본이 만들어진 시각을 적는다. 지금 시각을 적으면
// 사흘 묵은 수집본도 신선해 보여 72시간 경보가 눈이 멀고, 노트북이 죽어도 아무도 모른다(09-14 사고와 같다).
fs.writeFileSync(COLLECTED_AT, JSON.stringify({ at: rawAt ?? new Date().toISOString() }));
{
  const counts = `e약은요 ${drugs.length}, 낱알 ${pills.length}, 허가 ${permits.length}`;
  const rawAgeH = rawAt ? (Date.now() - Date.parse(rawAt)) / 3_600_000 : 0;
  if (rawAgeH > STALE_AFTER_HOURS) {
    console.warn(`[build-index] 수집본이 ${Math.floor(rawAgeH)}시간 묵었다. 배포는 하되 잡은 마지막에 실패 처리된다.`);
    reportIndexStatus(true, `수집본이 ${Math.floor(rawAgeH)}시간 전 것 (${counts})`);
  } else {
    reportIndexStatus(false, `${rawAt ? `수집본 ${Math.floor(rawAgeH)}시간 전` : '신선 수집'} (${counts})`);
  }
}

const sizes = {
  'drug-names': fs.statSync(path.join(OUT_DIR, 'drug-names.json')).size,
  'permit-meta': fs.statSync(path.join(OUT_DIR, 'permit-meta.json')).size,
  'ingredient-idx': fs.statSync(path.join(OUT_DIR, 'ingredient-idx.json')).size,
  'class-idx': fs.statSync(path.join(OUT_DIR, 'class-idx.json')).size,
  'entp-idx': fs.statSync(path.join(OUT_DIR, 'entp-idx.json')).size,
  'search-idx': fs.statSync(path.join(OUT_DIR, 'search-idx.json')).size,
  'popular-seq': fs.statSync(path.join(OUT_DIR, 'popular-seq.json')).size,
  'recent-permits': fs.statSync(path.join(OUT_DIR, 'recent-permits.json')).size,
};
const totalKB = Object.values(sizes).reduce((a, b) => a + b, 0) / 1024;

console.log(`[build-index] 완료 ${(Date.now() - t0) / 1000}s, 합계 ${totalKB.toFixed(0)}KB`);
console.log('  파일:', JSON.stringify(Object.fromEntries(
  Object.entries(sizes).map(([k, v]) => [k, `${(v / 1024).toFixed(0)}KB`])
), null, 2));

// ─── 약 sitemap 분할 (정적 파일) ─────────────────────────
// 단일 5.66MB sitemap 은 Google 이 '가져올 수 없음' → 15,000개씩 정적 파일로 분할.
// SSR 동적 라우트는 파일/디렉토리 이름 충돌로 불안정 → public/ 정적 파일로 생성.
// public/sitemap.xml(index) 이 정적 8페이지(sitemap-0.xml) + 약 분할들을 가리킴.
{
  const PER = 15000;
  const PUB = path.join(process.cwd(), 'public');
  const chunks = Math.ceil(searchIdx.length / PER);
  const indexEntries = ['  <sitemap><loc>https://medikr.kr/sitemap-0.xml</loc></sitemap>'];
  for (let i = 0; i < chunks; i++) {
    const slice = searchIdx.slice(i * PER, (i + 1) * PER);
    const urls = slice
      .map(([seq]) => `  <url><loc>https://medikr.kr/drug/${seq}/</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>`)
      .join('\n');
    fs.writeFileSync(
      path.join(PUB, `sitemap-drugs-${i}.xml`),
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`
    );
    indexEntries.push(`  <sitemap><loc>https://medikr.kr/sitemap-drugs-${i}.xml</loc></sitemap>`);
  }
  fs.writeFileSync(
    path.join(PUB, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${indexEntries.join('\n')}\n</sitemapindex>`
  );
  console.log(`[build-index] sitemap: ${chunks} 분할 (${searchIdx.length} 약) → public/sitemap.xml + sitemap-drugs-0..${chunks - 1}.xml`);
}

// ─── D1 seed SQL ─────────────────────────────────────────
// drug 페이지가 식약처 API(3-7s) 대신 D1 조회(ms)하도록 약 상세를 tb_drug_cache 에 적재.
// 허가(43k) 기준 + e약은요 텍스트 + 낱알 외형 통합. wrangler d1 execute --file 로 적재(build.yml).
function sqlStr(s: string | undefined | null): string {
  if (s == null || s === '') return 'NULL';
  return `'${String(s).replace(/'/g, "''")}'`;
}
const COLS =
  'item_seq,item_name,entp_name,eng_name,efcy,use_method,atpn_warn,atpn,intrc,se,deposit,item_image,shape,color,print_mark,class_name,otc,form,pill_image,permit_date,spclty,prdct_type,prmisn_no,ingr_name';
function seedRow(seq: string, name: string): string {
  const d = drugMap.get(seq);
  const pill = pillMap.get(seq);
  const p = permitMap.get(seq);
  const vals = [
    sqlStr(seq), sqlStr(name), sqlStr(p?.ENTP_NAME ?? d?.entpName), sqlStr(p?.ITEM_ENG_NAME),
    sqlStr(d?.efcyQesitm), sqlStr(d?.useMethodQesitm), sqlStr(d?.atpnWarnQesitm), sqlStr(d?.atpnQesitm),
    sqlStr(d?.intrcQesitm), sqlStr(d?.seQesitm), sqlStr(d?.depositMethodQesitm), sqlStr(d?.itemImage),
    sqlStr(pill?.DRUG_SHAPE), sqlStr([pill?.COLOR_CLASS1, pill?.COLOR_CLASS2].filter(Boolean).join(', ')),
    sqlStr([pill?.PRINT_FRONT, pill?.PRINT_BACK].filter(Boolean).join(' / ')),
    sqlStr(pill?.CLASS_NAME), sqlStr(pill?.ETC_OTC_NAME), sqlStr(pill?.FORM_CODE_NAME), sqlStr(pill?.ITEM_IMAGE),
    sqlStr(p?.ITEM_PERMIT_DATE), sqlStr(p?.SPCLTY_PBLC), sqlStr(p?.PRDUCT_TYPE), sqlStr(p?.PRDUCT_PRMISN_NO), sqlStr(p?.ITEM_INGR_NAME),
  ];
  return `INSERT OR REPLACE INTO tb_drug_cache (${COLS}) VALUES (${vals.join(',')});`;
}

const seedLines: string[] = [];
const seededSeqs = new Set<string>();
for (const p of permits) {
  if (!p.ITEM_SEQ || seededSeqs.has(p.ITEM_SEQ)) continue;
  const name = drugMap.get(p.ITEM_SEQ)?.itemName ?? p.ITEM_NAME;
  if (!name) continue;
  seededSeqs.add(p.ITEM_SEQ);
  seedLines.push(seedRow(p.ITEM_SEQ, name));
}
// 허가에 없고 e약은요에만 있는 약 (드묾)
for (const d of drugs) {
  if (seededSeqs.has(d.itemSeq)) continue;
  seededSeqs.add(d.itemSeq);
  seedLines.push(seedRow(d.itemSeq, d.itemName));
}
const seedPath = path.join(process.cwd(), 'migrations', 'seed-drugs.sql');

// ─── D1 에는 바뀐 행만 쓴다 ───────────────────────────────
// 전체 seed 를 매일 INSERT OR REPLACE 하면 행마다 본행과 인덱스 2개를 지웠다 다시 써서
// 하루 약 17만 행이 쓰인다. D1 무료 한도(하루 10만 행 쓰기)를 매번 넘겨, 그 뒤로는
// 그날 하루 D1 쓰기가 전부 막혔다(방문자 카운터 포함). 2026-10 Cloudflare 알림으로 발견.
// 실제로 바뀌는 약은 하루 수십 건이다.
//
// 비교 기준은 직전 빌드가 남긴 전체 seed(seed-drugs.sql)다. actions/cache 가 복원하고,
// 워크플로우는 D1 적재가 실패한 날에는 스냅샷을 저장하지 않는다. 그래서 이 파일은
// 항상 'D1 에 실제로 들어간 상태'와 같다. 기준이 없으면(캐시 소실) 전체를 한 번 쓴다.
// 허가 목록에서 빠진 약을 지우지 않는 것은 예전 INSERT OR REPLACE 방식과 같다.
const SEQ_RE = /VALUES \('((?:[^']|'')*)'/;
const seqOf = (line: string): string | undefined => SEQ_RE.exec(line)?.[1];
const baseBySeq = new Map<string, string>();
if (fs.existsSync(seedPath)) {
  for (const line of fs.readFileSync(seedPath, 'utf-8').split('\n')) {
    const seq = seqOf(line);
    if (seq) baseBySeq.set(seq, line);
  }
}
const delta = seedLines.filter((line) => {
  const seq = seqOf(line);
  return !seq || baseBySeq.get(seq) !== line;
});

fs.writeFileSync(seedPath, seedLines.join('\n'));
console.log(`[build-index] D1 seed: ${seedLines.length} rows, ${(fs.statSync(seedPath).size / 1024 / 1024).toFixed(1)}MB → ${seedPath}`);

// 바뀐 것이 없으면 파일을 만들지 않는다. 워크플로우는 파일이 있을 때만 적재 스텝을 돈다.
const deltaPath = path.join(process.cwd(), 'migrations', 'seed-drugs-delta.sql');
fs.rmSync(deltaPath, { force: true });
if (delta.length > 0) fs.writeFileSync(deltaPath, delta.join('\n'));
if (baseBySeq.size === 0) {
  console.warn(`[build-index] D1 비교 기준 seed 가 없다. 전체 ${delta.length} 행을 적재한다 (D1 하루 쓰기 한도를 넘는다).`);
} else {
  console.log(`[build-index] D1 변경분: ${delta.length} 행 (기준 ${baseBySeq.size} 행)${delta.length ? ` → ${deltaPath}` : ', 적재 생략'}`);
}
