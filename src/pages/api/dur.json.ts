import type { APIRoute } from 'astro';
import { getDurResult } from '../../lib/mfds';
import { jsonResponse, corsHeaders } from '../../lib/api-cors';

// GET /api/dur.json?seq=195700020 — 병용금기(DUR). drug 페이지가 client-side 로 호출
// (식약처 DUR API 가 느려 SSR 을 막지 않도록 분리)
export const prerender = false;

export const OPTIONS: APIRoute = () => new Response(null, { headers: corsHeaders });

export const GET: APIRoute = async ({ url }) => {
  const seq = (url.searchParams.get('seq') ?? '').trim();
  if (!seq) return jsonResponse({ taboos: [], error: 'seq required' }, { status: 400 });
  const { ok, taboos } = await getDurResult(seq);
  // 식약처 조회가 실패했을 때 200 과 빈 목록을 주면 '병용금기 없음'으로 읽힌다.
  // 실패는 503 으로 알리고 taboos 칸을 두지 않는다.
  if (!ok) return jsonResponse({ error: 'dur_unavailable' }, { status: 503 });
  return jsonResponse(
    {
      taboos: taboos.map((t) => ({
        name: t.MIXTURE_ITEM_NAME ?? '',
        content: t.PROHBT_CONTENT ?? '',
      })),
    },
    { cache: 86400 } // 하루 캐시
  );
};
