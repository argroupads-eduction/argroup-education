/**
 * Hostinger-only entry (panel Start / Entry file: server.js).
 * Amplify does NOT use this file.
 *
 * Hostinger's supervisor requires THIS process to call http.Server#listen()
 * within ~3 seconds. Spawning Next (or requiring a file that only starts when
 * require.main === module) leaves the parent without listen() → 504 + restart loop.
 *
 * Strategy: listen immediately, then attach the Next request handler in-process.
 * Fast path: serve public/ + /.next/static from disk (bypass Next) and cache HTML.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { parse } = require('url');

const root = __dirname;
const port = parseInt(String(process.env.PORT || '3000'), 10);
const hostname = '0.0.0.0';

Object.assign(process.env, {
  PORT: String(port),
  HOSTNAME: hostname,
  HOSTINGER: '1',
  SKIP_WP_MEDIA_BUNDLE: '1',
  NODE_ENV: process.env.NODE_ENV || 'production',
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// Default 5 min in-memory HTML cache (set HTML_CACHE_TTL_MS=0 to disable).
const HTML_TTL_MS = Math.max(0, parseInt(process.env.HTML_CACHE_TTL_MS ?? '300000', 10) || 0);
const HTML_CACHE_MAX = Math.max(10, parseInt(process.env.HTML_CACHE_MAX || '200', 10) || 200);
const htmlCache = new Map();

function findServer(dir, depth = 0) {
  if (depth > 8 || !fs.existsSync(dir)) return null;
  const direct = path.join(dir, 'server.js');
  if (fs.existsSync(direct)) return direct;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (name === 'node_modules') continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isDirectory()) {
        const hit = findServer(full, depth + 1);
        if (hit) return hit;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

const candidates = [
  path.join(root, 'apps', 'frontend', '.next', 'standalone'),
  path.join(root, '.next', 'standalone'),
  path.join(process.cwd(), 'apps', 'frontend', '.next', 'standalone'),
  path.join(process.cwd(), 'standalone'),
];

let serverJs = null;
for (const c of candidates) {
  serverJs = findServer(c);
  if (serverJs) break;
}

let appDirReady = null;

function safeDecode(p) {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

function underRoot(rootDir, filePath) {
  const rootResolved = path.resolve(rootDir);
  const resolved = path.resolve(filePath);
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
  return resolved === rootResolved || resolved.startsWith(prefix);
}

function cacheControlFor(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'sw.js') return 'no-cache, no-store, must-revalidate';
  if (filePath.includes(`${path.sep}_next${path.sep}static${path.sep}`)) {
    return 'public, max-age=31536000, immutable';
  }
  const ext = path.extname(filePath).toLowerCase();
  if (
    ['.webp', '.png', '.jpg', '.jpeg', '.gif', '.avif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.otf'].includes(
      ext
    )
  ) {
    return 'public, max-age=31536000, immutable';
  }
  if (['.js', '.css', '.mjs'].includes(ext)) {
    return 'public, max-age=86400, stale-while-revalidate=604800';
  }
  return 'public, max-age=3600, stale-while-revalidate=86400';
}

function sendFile(req, res, filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Content-Length': st.size,
    'Cache-Control': cacheControlFor(filePath),
    'Last-Modified': st.mtime.toUTCString(),
    'X-AR-Static': '1',
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return true;
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
  return true;
}

function tryServeStatic(req, res) {
  if (!appDirReady) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const { pathname: rawPath } = parse(req.url || '/', true);
  const pathname = safeDecode(rawPath || '/');
  if (!pathname || pathname === '/' || pathname.includes('\0') || pathname.includes('..')) {
    return false;
  }
  if (pathname.startsWith('/api/')) return false;

  let filePath = null;
  if (pathname.startsWith('/_next/static/')) {
    const rel = pathname.slice('/_next/static/'.length);
    filePath = path.join(appDirReady, '.next', 'static', rel);
    if (!underRoot(path.join(appDirReady, '.next', 'static'), filePath)) return false;
  } else {
    filePath = path.join(appDirReady, 'public', pathname);
    if (!underRoot(path.join(appDirReady, 'public'), filePath)) return false;
  }

  return sendFile(req, res, filePath);
}

function normalizeHtmlKey(pathname) {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function isRscOrDataRequest(reqUrl) {
  const { query } = parse(reqUrl || '/', true);
  if (!query || typeof query !== 'object') return false;
  return (
    Object.prototype.hasOwnProperty.call(query, '_rsc') ||
    Object.prototype.hasOwnProperty.call(query, '__nextDataReq') ||
    Object.prototype.hasOwnProperty.call(query, '_nextBubble')
  );
}

function shouldCacheHtml(pathname, method, reqUrl) {
  if (!(HTML_TTL_MS > 0)) return false;
  if (method !== 'GET') return false;
  if (!pathname) return false;
  if (pathname.startsWith('/api/')) return false;
  if (pathname.startsWith('/_next/')) return false;
  if (pathname.includes('.')) return false;
  // Never serve/store full HTML for Next.js RSC flight requests.
  if (reqUrl && isRscOrDataRequest(reqUrl)) return false;
  return true;
}

function isCompressedBody(body, contentEncoding) {
  if (contentEncoding && String(contentEncoding).toLowerCase() !== 'identity') return true;
  if (!body || body.length < 2) return false;
  if (body[0] === 0x1f && body[1] === 0x8b) return true;
  return false;
}

function rememberHtml(key, statusCode, headers, body) {
  if (statusCode !== 200 || !body || !body.length) return;
  if (isCompressedBody(body, headers && headers['Content-Encoding'])) return;
  if (htmlCache.size >= HTML_CACHE_MAX) {
    const oldest = htmlCache.keys().next().value;
    if (oldest !== undefined) htmlCache.delete(oldest);
  }
  const outHeaders = { ...headers };
  outHeaders['Cache-Control'] =
    outHeaders['Cache-Control'] ||
    'public, max-age=180, s-maxage=600, stale-while-revalidate=86400';
  outHeaders['CDN-Cache-Control'] =
    outHeaders['CDN-Cache-Control'] || 'public, s-maxage=600, stale-while-revalidate=86400';
  outHeaders['X-AR-Html-Cache'] = 'STORE';
  outHeaders['Content-Length'] = Buffer.byteLength(body);
  htmlCache.set(key, {
    expires: Date.now() + HTML_TTL_MS,
    statusCode,
    headers: outHeaders,
    body,
  });
}

function tryServeHtmlCache(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (isRscOrDataRequest(req.url || '/')) return false;
  const { pathname: rawPath } = parse(req.url || '/', true);
  const key = normalizeHtmlKey(safeDecode(rawPath || '/'));
  if (!shouldCacheHtml(key, 'GET', req.url)) return false;
  const hit = htmlCache.get(key);
  if (!hit || hit.expires <= Date.now()) {
    if (hit) htmlCache.delete(key);
    return false;
  }
  const headers = { ...hit.headers, 'X-AR-Html-Cache': 'HIT' };
  if (req.method === 'HEAD') {
    res.writeHead(hit.statusCode, headers);
    res.end();
    return true;
  }
  res.writeHead(hit.statusCode, headers);
  res.end(hit.body);
  return true;
}

function wrapHtmlCache(handle) {
  return (req, res) => {
    if (tryServeStatic(req, res)) return;
    if (tryServeHtmlCache(req, res)) return;

    const { pathname: rawPath } = parse(req.url || '/', true);
    const key = normalizeHtmlKey(safeDecode(rawPath || '/'));
    const cacheable = shouldCacheHtml(key, req.method || 'GET', req.url);
    if (!cacheable) {
      return handle(req, res, parse(req.url || '/', true));
    }

    const chunks = [];
    let statusCode = 200;
    const headerBag = {};
    const origWriteHead = res.writeHead.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.writeHead = function patchedWriteHead(code, reasonOrHeaders, maybeHeaders) {
      statusCode = typeof code === 'number' ? code : statusCode;
      let headers = maybeHeaders;
      if (typeof reasonOrHeaders === 'object' && reasonOrHeaders) headers = reasonOrHeaders;
      if (headers && typeof headers === 'object') {
        for (const [k, v] of Object.entries(headers)) {
          headerBag[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }
      return origWriteHead(code, reasonOrHeaders, maybeHeaders);
    };

    const origSetHeader = res.setHeader.bind(res);
    res.setHeader = function patchedSetHeader(name, value) {
      headerBag[String(name).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      return origSetHeader(name, value);
    };

    res.write = function patchedWrite(chunk, encoding, cb) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };

    res.end = function patchedEnd(chunk, encoding, cb) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const body = Buffer.concat(chunks);
      const ct = headerBag['content-type'] || '';
      const contentEncoding = headerBag['content-encoding'] || '';
      if (
        ct.includes('text/html') &&
        statusCode === 200 &&
        !headerBag['set-cookie'] &&
        !isCompressedBody(body, contentEncoding)
      ) {
        rememberHtml(
          key,
          statusCode,
          {
            'Content-Type': ct || 'text/html; charset=utf-8',
            'Cache-Control':
              headerBag['cache-control'] ||
              'public, max-age=180, s-maxage=600, stale-while-revalidate=86400',
            'CDN-Cache-Control':
              headerBag['cdn-cache-control'] ||
              'public, s-maxage=600, stale-while-revalidate=86400',
          },
          body
        );
      }
      return origEnd(chunk, encoding, cb);
    };

    return handle(req, res, parse(req.url || '/', true));
  };
}

/** Temporary handler until Next.prepare() finishes */
let requestHandler = (req, res) => {
  if (tryServeStatic(req, res)) return;
  res.statusCode = 503;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Retry-After', '2');
  res.end('Starting...');
};

const server = http.createServer((req, res) => {
  try {
    requestHandler(req, res);
  } catch (err) {
    console.error('[hostinger-server] request error', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end('Internal Server Error');
    }
  }
});

// CRITICAL: Hostinger watches THIS process — bind before loading Next.
server.listen(port, hostname, () => {
  console.log(`[hostinger-server] listen() OK http://${hostname}:${port}`);
});

function loadNextFrom(appDir) {
  const resolved = require.resolve('next', { paths: [appDir, root] });
  return require(resolved);
}

function applyStandaloneConfig(appDir) {
  const requiredPath = path.join(appDir, '.next', 'required-server-files.json');
  if (!fs.existsSync(requiredPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(requiredPath, 'utf8'));
    const config = parsed.config || parsed;
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(config);
    return config;
  } catch (err) {
    console.warn('[hostinger-server] could not read required-server-files.json', err.message);
    return null;
  }
}

async function attachNext() {
  if (!serverJs) {
    throw new Error(
      'standalone server.js not found — run npm run hostinger:build on Hostinger first'
    );
  }

  const appDir = path.dirname(serverJs);
  appDirReady = appDir;
  console.log('[hostinger-server] attaching Next from', appDir);
  process.chdir(appDir);

  const conf = applyStandaloneConfig(appDir);
  const next = loadNextFrom(appDir);
  const app = next({
    dev: false,
    dir: appDir,
    conf: conf || undefined,
  });

  await app.prepare();
  const handle = app.getRequestHandler();
  requestHandler = wrapHtmlCache(handle);
  console.log(
    '[hostinger-server] Next.js handler ready (static disk + HTML cache TTL=' + HTML_TTL_MS + 'ms)'
  );
}

// Sitemap watcher → IndexNow (Bing, which feeds ChatGPT search / Copilot; Yandex etc.).
// CMS publishes reach the sitemap without a deploy; this pings engines for new URLs.
// INDEXNOW_WATCH_MS=0 disables.
const INDEXNOW_WATCH_MS = Math.max(0, parseInt(process.env.INDEXNOW_WATCH_MS ?? '600000', 10) || 0);
const INDEXNOW_KEY = (
  process.env.INDEXNOW_KEY ||
  process.env.NEXT_PUBLIC_INDEXNOW_KEY ||
  'argroup-indexnow-7f3c9e2b1d4a8'
).trim();
const INDEXNOW_STATE_FILE =
  process.env.INDEXNOW_STATE_FILE || path.join(root, '.indexnow-sitemap-state.json');

let indexNowState = null;

function readIndexNowState() {
  if (indexNowState) return indexNowState;
  try {
    indexNowState = JSON.parse(fs.readFileSync(INDEXNOW_STATE_FILE, 'utf8'));
  } catch {
    indexNowState = null;
  }
  return indexNowState;
}

function writeIndexNowState(state) {
  indexNowState = state;
  try {
    fs.writeFileSync(INDEXNOW_STATE_FILE, JSON.stringify(state));
  } catch (err) {
    console.warn('[indexnow-watch] state not persisted:', err.message);
  }
}

function parseSitemap(xml) {
  const urls = {};
  for (const block of xml.match(/<url>[\s\S]*?<\/url>/g) || []) {
    const loc = (block.match(/<loc>([^<]+)<\/loc>/) || [])[1];
    if (!loc) continue;
    urls[loc.trim()] = ((block.match(/<lastmod>([^<]+)<\/lastmod>/) || [])[1] || '').trim();
  }
  return urls;
}

const PUBLIC_SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL ||
  process.env.SITE_URL ||
  'https://www.argroupofeducation.com'
).replace(/\/+$/, '');

// Under Hostinger's lsnode the app may not be on 127.0.0.1:PORT (listen() is proxied,
// often to a unix socket), so ask the server where it is actually bound.
function fetchSitemapLocal() {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    if (!addr) return reject(new Error('server not bound'));
    const target =
      typeof addr === 'string'
        ? { socketPath: addr }
        : { host: '127.0.0.1', port: addr.port || port };
    const req = http.get(
      {
        ...target,
        path: '/sitemap.xml',
        headers: { host: new URL(PUBLIC_SITE_URL).host, 'user-agent': 'ar-indexnow-watch' },
        timeout: 60000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`local sitemap ${res.statusCode}`));
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('local sitemap timeout')));
    req.on('error', reject);
  });
}

async function fetchSitemapXml() {
  try {
    return await fetchSitemapLocal();
  } catch (localErr) {
    const res = await fetch(`${PUBLIC_SITE_URL}/sitemap.xml?indexnow-watch=${Date.now()}`, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 ar-indexnow-watch',
      },
    });
    if (!res.ok) {
      throw new Error(`local: ${localErr.message}; public sitemap ${res.status}`);
    }
    return res.text();
  }
}

async function checkSitemapForIndexNow() {
  if (typeof fetch !== 'function' || !INDEXNOW_KEY) return;
  const startedAt = Date.now();
  const current = parseSitemap(await fetchSitemapXml());
  const locs = Object.keys(current);
  if (!locs.length) return;

  const previous = readIndexNowState();
  if (!previous || !previous.urls) {
    writeIndexNowState({ urls: current, seededAt: new Date().toISOString() });
    console.log('[indexnow-watch] seeded with', locs.length, 'sitemap URLs');
    return;
  }

  // A CMS timeout can shrink the sitemap temporarily — skip instead of re-pinging everything later.
  const previousCount = Object.keys(previous.urls).length;
  if (locs.length < previousCount * 0.9) {
    console.warn('[indexnow-watch] sitemap shrank', previousCount, '→', locs.length, '— skipped');
    return;
  }

  // Hub URLs get lastmod=now on every request; only real CMS dates count as "updated".
  const changed = locs.filter((loc) => {
    const before = previous.urls[loc];
    if (before === undefined) return true;
    const after = current[loc];
    if (!after || after === before) return false;
    const afterMs = Date.parse(after);
    return Number.isFinite(afterMs) && afterMs < startedAt - 120000;
  });

  writeIndexNowState({ urls: current, seededAt: previous.seededAt });
  if (!changed.length) return;

  const origin = new URL(locs[0]).origin;
  const body = {
    host: new URL(origin).host,
    key: INDEXNOW_KEY,
    keyLocation: `${origin}/${INDEXNOW_KEY}.txt`,
    urlList: [...new Set([...changed, `${origin}/llms.txt`, `${origin}/sitemap.xml`])].slice(0, 10000),
  };
  const ping = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
  console.log('[indexnow-watch] submitted', changed.length, 'changed URLs → status', ping.status);
}

function startIndexNowWatcher() {
  if (!(INDEXNOW_WATCH_MS > 0)) return;
  const run = () =>
    checkSitemapForIndexNow().catch((err) =>
      console.warn(
        '[indexnow-watch] check failed:',
        err.message,
        err.cause ? `(${err.cause.code || err.cause.message})` : ''
      )
    );
  setTimeout(run, 60000).unref();
  setInterval(run, INDEXNOW_WATCH_MS).unref();
}

attachNext()
  .then(startIndexNowWatcher)
  .catch((err) => {
    console.error('[hostinger-server] failed to start Next.js', err);
    process.exit(1);
  });
