import path from 'node:path';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { getWpMediaOrigin } from '@/lib/wpMediaUrl';

const MIME: Record<string, string> = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

function dashVariants(filename: string): string[] {
  const out = new Set([filename]);
  out.add(filename.replace(/[\u2013\u2014]/g, '-'));
  out.add(filename.replace(/-/g, '\u2013'));
  return [...out];
}

function encodeWpContentUrl(origin: string, relativePath: string): string {
  const safe = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const encoded = safe
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${origin}/wp-content/${encoded}`;
}

/** Elementor thumb → try full upload path without hash suffix. */
function elementorThumbAlternates(relativePath: string): string[] {
  if (!relativePath.includes('elementor/thumbs/')) return [];

  const file = relativePath.split('/').pop() ?? '';
  const match = file.match(/^(.+)-[a-z0-9]{16,}\.(jpe?g|png|webp|gif|avif)$/i);
  if (!match) return [];

  const baseFile = `${match[1]}.${match[2]}`;
  // Prefer recent upload months first (MD/MS / college assets cluster in mid–late year).
  const years = ['2025', '2024', '2026', '2023', '2022', '2021', '2020', '2018', '2017'];
  const months = ['09', '10', '08', '07', '06', '05', '04', '03', '02', '01', '11', '12'];

  const alts: string[] = [];
  for (const year of years) {
    for (const month of months) {
      alts.push(`uploads/${year}/${month}/${baseFile}`);
    }
  }
  alts.push(`uploads/${baseFile}`);
  return alts;
}

const PUBLIC_WP_ROOT = path.join(process.cwd(), 'public', 'wp-content');

function resolvePublicWpFile(relativePath: string): string | null {
  const safe = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_WP_ROOT, safe);
  const root = path.resolve(PUBLIC_WP_ROOT);
  if (!resolved.startsWith(root + path.sep) && resolved !== root) return null;
  return resolved;
}

/** Lazy basename → relative uploads path (fixes Elementor thumbs + moved month folders). */
let basenameIndex: Map<string, string> | null = null;

function buildBasenameIndex(): Map<string, string> {
  const map = new Map<string, string>();
  const uploadsRoot = path.join(PUBLIC_WP_ROOT, 'uploads');
  if (!existsSync(uploadsRoot)) return map;

  const stack = [uploadsRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(full);
        continue;
      }
      const key = name.toLowerCase();
      if (!map.has(key)) {
        const rel = path.relative(PUBLIC_WP_ROOT, full).replace(/\\/g, '/');
        map.set(key, rel);
      }
    }
  }
  return map;
}

function lookupByBasename(filename: string): string | null {
  if (!filename) return null;
  if (!basenameIndex) basenameIndex = buildBasenameIndex();
  return basenameIndex.get(filename.toLowerCase()) ?? null;
}

function elementorBaseFilename(relativePath: string): string | null {
  if (!relativePath.includes('elementor/thumbs/')) return null;
  const file = relativePath.split('/').pop() ?? '';
  const match = file.match(/^(.+)-[a-z0-9]{16,}\.(jpe?g|png|webp|gif|avif)$/i);
  if (!match) return null;
  return `${match[1]}.${match[2]}`;
}

/**
 * Read bundled media from public/wp-content via fs.
 * NEVER fetch our own /wp-content URLs — next.config rewrites misses back to
 * this route and that creates an infinite proxy storm.
 */
async function readBundledStatic(relativePath: string): Promise<Buffer | null> {
  const filePath = resolvePublicWpFile(relativePath);
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return await readFile(filePath);
  } catch {
    return null;
  }
}

async function readBundledWithFallbacks(relativePath: string): Promise<Buffer | null> {
  const direct = await readBundledStatic(relativePath);
  if (direct) return direct;

  // Elementor thumb → original upload by hash-stripped name (any year/month on disk).
  const base = elementorBaseFilename(relativePath);
  if (base) {
    const byName = lookupByBasename(base);
    if (byName) {
      const hit = await readBundledStatic(byName);
      if (hit) return hit;
    }
    // Also try common extension swaps (webp thumb → jpg original).
    const stem = base.replace(/\.[^.]+$/, '');
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
      const alt = lookupByBasename(`${stem}${ext}`);
      if (!alt) continue;
      const hit = await readBundledStatic(alt);
      if (hit) return hit;
    }
  }

  // Exact filename may live under a different uploads/YYYY/MM folder.
  const file = relativePath.split('/').pop() ?? '';
  const byExact = lookupByBasename(file);
  if (byExact && byExact !== relativePath) {
    const hit = await readBundledStatic(byExact);
    if (hit) return hit;
  }

  for (const alt of elementorThumbAlternates(relativePath)) {
    const altBundled = await readBundledStatic(alt);
    if (altBundled) return altBundled;
  }

  return null;
}

function isImageResponse(res: Response): boolean {
  const contentType = res.headers.get('content-type') ?? '';
  return contentType.startsWith('image/') || contentType.includes('octet-stream');
}

/** True when WP_MEDIA_ORIGIN points at this marketing site (self-proxy = slow storm). */
function isSelfOrBlockedMediaOrigin(origin: string): boolean {
  if (!origin) return true;
  if (/hostingersite\.com/i.test(origin)) return true;
  try {
    const host = new URL(origin).hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'argroupofeducation.com') return true;
    if (host === 'localhost' || host === '127.0.0.1') return true;
  } catch {
    return true;
  }
  return false;
}

function filenameExtSwaps(filename: string): string[] {
  const stem = filename.replace(/\.[^.]+$/, '');
  const out = new Set<string>([filename]);
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']) {
    out.add(`${stem}${ext}`);
  }
  return [...out];
}

/**
 * Fetch from a *separate* legacy WP/media host only.
 * Cap candidates + short timeout so misses fail fast on shared Hostinger CPU.
 *
 * Priority (safe for blogs/frontend — HTML paths stay unchanged):
 * 1) exact path
 * 2) Media Library restore locations (uploads/YYYY/MM/file, uploads/file)
 * 3) few Elementor original-month probes
 */
async function fetchRemoteWpMedia(relativePath: string): Promise<Response | null> {
  const origin = (getWpMediaOrigin() || '').replace(/\/$/, '');
  // Never remote-fetch our own Node app (docs used to set WP_MEDIA_ORIGIN=www → 20–30s 404s).
  if (!origin || isSelfOrBlockedMediaOrigin(origin)) return null;

  const safe = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const file = safe.split('/').pop() ?? '';
  const now = new Date();
  const y = String(now.getUTCFullYear());
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');

  const candidates: string[] = [];
  const add = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  add(safe);

  // Fast restore paths first (historic sitemap/HTML still request old year/month).
  for (const name of filenameExtSwaps(file)) {
    for (const variant of dashVariants(name)) {
      add(`uploads/${y}/${m}/${variant}`);
      add(`uploads/2026/11/${variant}`);
      add(`uploads/${variant}`);
    }
  }

  // Elementor thumb → a few likely original upload locations (not full year×month grid).
  const elBase = elementorBaseFilename(safe);
  if (elBase) {
    for (const name of filenameExtSwaps(elBase)) {
      add(`uploads/2026/11/${name}`);
      add(`uploads/${name}`);
      add(`uploads/2025/09/${name}`);
      add(`uploads/2024/02/${name}`);
      add(`uploads/2024/01/${name}`);
    }
  }

  // Hard cap — keep remote tries small to avoid Hostinger 503 under bot crawl.
  const limited = candidates.slice(0, 8);

  for (const candidate of limited) {
    const urls = [encodeWpContentUrl(origin, candidate)];
    if (candidate.startsWith('uploads/uploads/')) {
      urls.push(encodeWpContentUrl(origin, candidate.replace(/^uploads\//, '')));
    }

    for (const url of urls) {
      try {
        const res = await fetch(url, {
          headers: {
            'User-Agent': 'ARGroupMediaProxy/1.0',
            Accept: 'image/*,*/*',
          },
          signal: AbortSignal.timeout(1_800),
          redirect: 'follow',
        });
        if (res.ok && res.body && isImageResponse(res)) return res;
      } catch {
        /* try next candidate */
      }
    }
  }

  return null;
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ path: string[] }> }
) {
  const { path: segments } = await context.params;
  if (!segments?.length) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const relativePath = segments
    .map((s) => decodeURIComponent(s))
    .join('/')
    .replace(/^\/+/, '')
    .replace(/^wp-content\//i, '');

  const serveBuffer = (buf: Buffer) =>
    new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type': contentTypeFor(relativePath),
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });

  const bundled = await readBundledWithFallbacks(relativePath);
  if (bundled) return serveBuffer(bundled);

  const remote = await fetchRemoteWpMedia(relativePath);
  if (remote?.ok) {
    try {
      // Buffer instead of piping remote.body — Hostinger/Next often throws
      // "failed to pipe response" when the upstream stream aborts mid-transfer.
      const bytes = new Uint8Array(await remote.arrayBuffer());
      if (bytes.byteLength === 0) {
        /* fall through to 404 */
      } else {
        const contentType = remote.headers.get('content-type') ?? contentTypeFor(relativePath);
        return new NextResponse(bytes, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
          },
        });
      }
    } catch {
      /* upstream closed early — treat as miss, do not crash the request */
    }
  }

  return NextResponse.json(
    {
      error: 'Media not found',
      hint: 'Put the file under public/wp-content/ (disk static). Do not set WP_MEDIA_ORIGIN to this site. Only set it to a separate legacy WP/media host if needed.',
    },
    {
      status: 404,
      headers: {
        // Never let CDNs cache misses as immutable (Cloudflare poisoned /wp-content 404s).
        'Cache-Control': 'private, no-store, max-age=0, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        'Cloudflare-CDN-Cache-Control': 'no-store',
      },
    }
  );
}
