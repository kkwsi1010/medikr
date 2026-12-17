// 홈 노트북 새벽 배치용 수집기: 식약처 3개 서비스를 data.go.kr 에서 직접 받아 원자료 묶음(gz)으로 쓴다.
// 업로드와 빌드 호출은 publish-mfds.mjs 가 한다. 이 스크립트는 astro build 를 하지 않는다.
// (astro build 는 식약처 키를 서버 번들에 박아 넣기 때문에 노트북에서 돌리지 않는다.)
//
// 중계(Cloudflare Worker)는 쓰지 않는다. MFDS_RELAY_URL 이 환경에 있어도 무시한다.
// 출력 파일: MFDS_RAW_OUT 또는 .mfds-out/mfds-raw.json.gz
// 종료 코드: 0 성공, 1 수집 부족 또는 점검 실패(업로드하면 안 됨), 2 키 없음
import fs from 'node:fs';
import path from 'node:path';
import { fetchAll, type EasyDrug, type PillIdent, type DrugPermit } from '../src/lib/mfds.ts';
import {
  MIN_SIZE, isShort, permitFieldProblems, serializeBundle, writeBundle, type Collected,
} from './lib/raw-bundle.ts';

const KEY = process.env.MFDS_API_KEY;
if (!KEY) {
  console.error('[collect] MFDS_API_KEY 가 없다. ~/.secrets/medikr.env 를 확인하라.');
  process.exit(2);
}

const OUT = process.env.MFDS_RAW_OUT || path.join(process.cwd(), '.mfds-out', 'mfds-raw.json.gz');
// build-index.ts 와 같은 재수집 대기. 짧은 장애로 하루를 통째로 놓치지 않게 한다.
const RECOLLECT_WAIT_MS = [2 * 60_000, 5 * 60_000];

async function collect(): Promise<Collected> {
  const [drugs, pills, permits] = await Promise.all([
    fetchAll<EasyDrug>('DrbEasyDrugInfoService', 'getDrbEasyDrugList', {}, 500),
    fetchAll<PillIdent>('MdcinGrnIdntfcInfoService03', 'getMdcinGrnIdntfcInfoList03', {}, 500),
    fetchAll<DrugPermit>('DrugPrdtPrmsnInfoService08', 'getDrugPrdtPrmsnInq08', {}, 600),
  ]);
  console.log(`  e약은요 ${drugs.length}, 낱알 ${pills.length}, 허가 ${permits.length}`);
  return { drugs, pills, permits };
}

const t0 = Date.now();
console.log('[collect] 식약처 수집 시작 (data.go.kr 직접)');
let c = await collect();
for (const waitMs of RECOLLECT_WAIT_MS) {
  if (!isShort(c)) break;
  console.warn(`[collect] 수집 부족. ${waitMs / 60_000}분 뒤 재수집`);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  c = await collect();
}

if (isShort(c)) {
  console.error(`[collect] 중단: 수집량이 정상 규모가 아니다 (최소 허가 ${MIN_SIZE.permits}, e약은요 ${MIN_SIZE.drugs}, 낱알 ${MIN_SIZE.pills}).`);
  console.error('  업로드하지 않는다. 직전에 올린 수집본이 그대로 남는다.');
  process.exit(1);
}
const problems = permitFieldProblems(c.permits);
if (problems.length > 0) {
  console.error('[collect] 중단: 허가 응답의 항목 이름이 기대와 다르다.');
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

const at = new Date().toISOString();
const json = serializeBundle(c, at);
// 릴리스 파일은 공개 저장소에서 누구나 받는다. 키가 섞여 들어가면 안 된다.
if (KEY.length >= 16 && (json.includes(KEY) || json.includes(encodeURIComponent(KEY)))) {
  console.error('[collect] 중단: 수집 결과에 인증키가 들어 있다. 업로드하지 않는다.');
  process.exit(1);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
const size = writeBundle(OUT, json);
console.log(`[collect] 완료 ${((Date.now() - t0) / 1000).toFixed(0)}s, ${(size / 1024 / 1024).toFixed(1)}MB gz, 수집 시각 ${at}`);
console.log(`  파일: ${OUT}`);
