// 수집 원자료 묶음의 형식과 점검.
//
// 홈 노트북의 새벽 배치(collect-mfds.ts)가 식약처에서 받은 원자료를 이 형식의 gz 파일로 만들어
// GitHub 릴리스에 올리고, GitHub 의 빌드(build-index.ts)가 그것을 읽어 색인과 D1 변경분을 만든다.
// 변경분 계산을 GitHub 쪽에 두는 이유: 기준(seed-drugs.sql)이 'D1 에 실제로 들어간 상태'여야 하는데
// 그것은 D1 적재가 성공한 날에만 캐시에 저장되기 때문이다. 노트북은 그 성공 여부를 모른다.
import fs from 'node:fs';
import zlib from 'node:zlib';
import type { EasyDrug, PillIdent, DrugPermit } from '../../src/lib/mfds.ts';

// build-index.ts 의 MIN_SIZE 와 같은 값이다. 바꿀 때 둘 다 바꾼다(검증 스크립트가 같은지 비교한다).
export const MIN_SIZE = { permits: 20000, drugs: 2000, pills: 10000 };

export type Collected = { drugs: EasyDrug[]; pills: PillIdent[]; permits: DrugPermit[] };
export type RawBundle = Collected & { v: 1; at: string };

export function isShort(c: Collected): boolean {
  return (
    c.permits.length < MIN_SIZE.permits ||
    c.drugs.length < MIN_SIZE.drugs ||
    c.pills.length < MIN_SIZE.pills
  );
}

// 항목 이름 변경 감지. 건수 게이트는 서비스 버전을 올리면서(07 에서 08) 항목 이름이 바뀌어도
// 건수가 정상이라 못 잡는다. 그대로 두면 ITEM_SEQ 를 못 읽어 drugNames 가 e약은요 4천 건으로
// 줄고 사이트맵 약 4만 URL 이 빠진 채 초록불로 배포된다(2026-08 사고와 같은 종류).
// 이름이 바뀌면 '채워진 행 수'가 0 으로 떨어지므로 그것을 본다. 필수 칸은 절반 미만,
// 나머지 칸은 전부 비었을 때만 문제로 봐서 일부 약의 빈 칸으로는 막히지 않게 한다.
export function permitFieldProblems(permits: DrugPermit[]): string[] {
  const rows = permits as unknown as Array<Record<string, unknown>>;
  const filled = (k: string) => rows.reduce((n, r) => (r[k] ? n + 1 : n), 0);
  const bad: string[] = [];
  for (const k of ['ITEM_SEQ', 'ITEM_NAME', 'ENTP_NAME', 'ITEM_PERMIT_DATE']) {
    const n = filled(k);
    if (n < rows.length * 0.5) bad.push(`${k}: ${rows.length} 행 중 ${n} 행만 채워짐`);
  }
  for (const k of ['ITEM_INGR_NAME', 'SPCLTY_PBLC', 'PRDUCT_TYPE', 'PRDUCT_PRMISN_NO']) {
    if (filled(k) === 0) bad.push(`${k}: 모든 행이 비어 있음`);
  }
  if (bad.length > 0) bad.push(`응답 첫 행의 항목: ${Object.keys(rows[0] ?? {}).join(', ')}`);
  return bad;
}

// 묶음을 gz 로 쓴다. 반환값은 직렬화한 JSON 문자열(키 유출 검사에 쓰라고 돌려준다)과 파일 크기.
export function serializeBundle(c: Collected, at: string): string {
  const bundle: RawBundle = { v: 1, at, ...c };
  return JSON.stringify(bundle);
}

export function writeBundle(file: string, json: string): number {
  const gz = zlib.gzipSync(Buffer.from(json, 'utf-8'), { level: 9 });
  fs.writeFileSync(file, gz);
  return gz.length;
}

// 읽기. 파일이 없거나 깨졌거나 형식이 다르면 error 를 돌려준다(던지지 않는다).
export function readBundle(file: string): RawBundle | { error: string } {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch (e) {
    return { error: `파일을 열 수 없다 (${e instanceof Error ? e.message : String(e)})` };
  }
  let b: Partial<RawBundle>;
  try {
    b = JSON.parse(zlib.gunzipSync(raw).toString('utf-8')) as Partial<RawBundle>;
  } catch (e) {
    return { error: `gz 또는 JSON 이 깨졌다 (${e instanceof Error ? e.message : String(e)})` };
  }
  if (b.v !== 1) return { error: `알 수 없는 형식 v=${String(b.v)}` };
  if (!Array.isArray(b.drugs) || !Array.isArray(b.pills) || !Array.isArray(b.permits)) {
    return { error: 'drugs, pills, permits 배열이 없다' };
  }
  if (typeof b.at !== 'string' || !Number.isFinite(Date.parse(b.at))) {
    return { error: `수집 시각(at)이 올바르지 않다: ${String(b.at)}` };
  }
  return b as RawBundle;
}
