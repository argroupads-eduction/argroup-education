import { blogPostPath, canonicalBlogSlug } from '@/lib/blogUtils';
import { buildSitemapEntries } from '@/lib/buildSitemapEntries';
import { plainTextFromHtml } from '@/lib/decodeHtmlEntities';
import { resolveInternalPath } from '@/lib/rewriteInternalLinks';
import { buildLlmsTxt } from '@/lib/seoCrawlConfig';
import { withServerTimeout } from '@/lib/serverTimeout';
import { getAllWpExportBlogPosts } from '@/lib/wpExportContent';

type LinkInfo = { title: string; description?: string };

const DESCRIPTION_MAX = 160;

function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

function shortDescription(html: string | null | undefined): string | undefined {
  const text = plainTextFromHtml(html || '').replace(/\s*\[(?:…|&hellip;|\.\.\.)\]\s*$/, '').trim();
  if (!text) return undefined;
  return text.length <= DESCRIPTION_MAX ? text : `${text.slice(0, DESCRIPTION_MAX - 1).trim()}…`;
}

function titleFromUrl(url: string, base: string): string {
  const path = url.slice(base.length).replace(/^\/+|\/+$/g, '');
  if (!path) return 'Home';
  return path
    .split('/')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        /* keep raw */
      }
      return decoded
        .split('-')
        .filter(Boolean)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
    })
    .join(' › ');
}

function linkLine(url: string, info: LinkInfo): string {
  const title = info.title.replace(/[[\]]/g, '').trim() || url;
  return info.description ? `- [${title}](${url}): ${info.description}` : `- [${title}](${url})`;
}

async function collectLinkInfo(base: string): Promise<Map<string, LinkInfo>> {
  const info = new Map<string, LinkInfo>();
  const { getWpBlogCatalog, getWpPageCatalog } = await import('@/lib/wpApi');
  const [posts, pages, bundlePosts] = await Promise.all([
    withServerTimeout(getWpBlogCatalog(500), 20000, null),
    withServerTimeout(getWpPageCatalog(500), 20000, null),
    getAllWpExportBlogPosts().catch(() => []),
  ]);

  for (const post of bundlePosts) {
    info.set(normalizeUrl(`${base}${blogPostPath(post.slug)}`), {
      title: plainTextFromHtml(post.title || post.slug),
      description: shortDescription(post.excerpt),
    });
  }
  for (const post of posts ?? []) {
    const slug = canonicalBlogSlug(post.slug);
    if (!slug) continue;
    info.set(normalizeUrl(`${base}${blogPostPath(slug)}`), {
      title: plainTextFromHtml(post.title || slug),
      description: shortDescription(post.excerpt),
    });
  }
  for (const page of pages ?? []) {
    const slug = page.slug?.trim();
    if (!slug) continue;
    const path = resolveInternalPath(slug);
    info.set(normalizeUrl(path === '/' ? base : `${base}${path}`), { title: page.title || slug });
  }
  return info;
}

/**
 * llms.txt built from the live sitemap, so every page and post published in the CMS
 * is listed without a deploy. Falls back to the curated guide if sources fail.
 */
export async function buildLiveLlmsTxt(baseUrl: string): Promise<string> {
  const base = baseUrl.replace(/\/$/, '');
  const curated = buildLlmsTxt(base);

  try {
    const [entries, info] = await Promise.all([buildSitemapEntries(base), collectLinkInfo(base)]);
    if (!entries.length) return curated;

    const listed = new Set(
      [...curated.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => normalizeUrl(m[1]))
    );
    const blogPrefix = `${base}/blog/`;
    const posts: { url: string; lastmod: string }[] = [];
    const pages: string[] = [];

    for (const entry of entries) {
      const url = normalizeUrl(entry.loc);
      if (!url.startsWith(base) || listed.has(url)) continue;
      listed.add(url);
      if (url.startsWith(blogPrefix)) {
        posts.push({ url, lastmod: String(entry.lastmod ?? '') });
      } else {
        pages.push(url);
      }
    }

    posts.sort((a, b) => b.lastmod.localeCompare(a.lastmod));
    pages.sort();

    const lines: string[] = [curated.trimEnd()];
    if (posts.length) {
      lines.push('', `## Blog posts (${posts.length}, newest first)`);
      for (const { url } of posts) {
        lines.push(linkLine(url, info.get(url) ?? { title: titleFromUrl(url, base) }));
      }
    }
    if (pages.length) {
      lines.push('', `## All pages (${pages.length})`);
      for (const url of pages) {
        lines.push(linkLine(url, info.get(url) ?? { title: titleFromUrl(url, base) }));
      }
    }
    return `${lines.join('\n')}\n`;
  } catch (error) {
    console.warn('[llms.txt] live entries skipped:', error);
    return curated;
  }
}
