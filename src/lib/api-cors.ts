// 모든 API endpoint 에서 공통으로 쓸 CORS + 캐시 헤더
export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export function jsonResponse(data: unknown, opts: { cache?: number; status?: number } = {}): Response {
  const { cache = 86400, status = 200 } = opts;
  // 오류 응답(4xx, 5xx)은 어떤 캐시에도 남기지 않는다. 실패가 하루 동안 굳는 것을 막는다.
  const cacheControl = status >= 400
    ? 'no-store'
    : `public, max-age=300, s-maxage=${cache}, stale-while-revalidate=604800`;
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      ...corsHeaders,
    },
  });
}
