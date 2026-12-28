import { buildLiveLlmsTxt } from '@/lib/llmsTxt';
import { getSiteUrl } from '@/lib/siteUrl';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const body = await buildLiveLlmsTxt(getSiteUrl());

  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=600, stale-while-revalidate=86400',
      'CDN-Cache-Control': 'public, s-maxage=600, stale-while-revalidate=86400',
    },
  });
}
