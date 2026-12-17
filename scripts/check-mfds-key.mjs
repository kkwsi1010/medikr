// 식약처 인증키 점검: 수집에 쓰는 3개 서비스에 각각 1건만 요청해 키가 통하는지 본다.
// 홈 노트북 새벽 배치가 수집 전에 부른다. 키가 틀린데 수집기를 돌리면 재수집 대기(2분, 5분)까지
// 7분을 헛되이 쓰고 원인도 흐려진다(2026-12-17 노트북 첫 시험에서 겪었다).
// 인증키는 어디에도 출력하지 않는다. 서비스별 HTTP 상태와 게이트웨이 오류 코드만 출력한다.
// 종료 코드: 0 전부 통과, 1 하나라도 실패, 2 키 없음
const KEY = process.env.MFDS_API_KEY;
if (!KEY) { console.error('[key] MFDS_API_KEY 가 없다'); process.exit(2); }

const BASE = 'https://apis.data.go.kr/1471000';
const targets = [
  ['DrbEasyDrugInfoService', 'getDrbEasyDrugList'],
  ['MdcinGrnIdntfcInfoService03', 'getMdcinGrnIdntfcInfoList03'],
  ['DrugPrdtPrmsnInfoService08', 'getDrugPrdtPrmsnInq08'],
];

let bad = 0;
for (const [svc, ep] of targets) {
  const q = new URLSearchParams({ serviceKey: KEY, type: 'json', pageNo: '1', numOfRows: '1' });
  let line;
  try {
    const res = await fetch(`${BASE}/${svc}/${ep}?${q}`, { signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    let j = null; try { j = JSON.parse(text); } catch { /* JSON 이 아닌 응답 */ }
    const gw = j?.OpenAPI_ServiceResponse?.cmmMsgHeader;
    const code = gw ? `게이트웨이 코드 ${gw.returnReasonCode} (${gw.errMsg})` : `resultCode ${j?.header?.resultCode ?? '?'}, 총 ${j?.body?.totalCount ?? '?'}건`;
    const ok = res.ok && !gw && j?.header?.resultCode === '00';
    if (!ok) bad++;
    line = `${ok ? '통과' : '실패'}  ${svc}: HTTP ${res.status}, ${code}`;
  } catch (e) {
    bad++;
    line = `실패  ${svc}: ${e instanceof Error ? e.message : String(e)}`;
  }
  console.log(`[key] ${line}`);
}
process.exit(bad === 0 ? 0 : 1);
