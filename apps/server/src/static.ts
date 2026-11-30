/**
 * The dashboard: static files from VGATE_DASHBOARD_DIR, with index.html for every other non-API path (the SPA routes
 * itself). The HTML carries a strict CSP: scripts and styles only from this origin, nothing framed, no plugins.
 */
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { Handler } from 'hono';
import type { AppEnv } from './http.ts';

export const DASHBOARD_CSP = [
  "default-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export function dashboardHandler(dir: string | undefined): Handler<AppEnv> {
  const root = dir ? resolve(dir) : null;
  return async (c) => {
    if (!root) return c.json({ error: 'not_found', message: 'The dashboard is not installed on this server.' }, 404);
    let path = c.req.path;
    try {
      path = decodeURIComponent(path);
    } catch {
      return c.json({ error: 'not_found', message: 'Not found.' }, 404);
    }
    let file = resolve(root, `.${path}`);
    // Only files strictly inside the root; anything else (traversal, the root itself) falls back to index.html.
    let found = !path.includes('\0') && file.startsWith(root + sep) && (await isFile(file));
    if (!found) {
      // A missing asset is a 404, not the SPA: a broken script tag should fail loudly. An asset is anything under
      // /assets/, or a path with a known asset extension outside the app's own routes; an app route that only looks
      // like a file (a release `1.0.0` under /p/...) is the SPA.
      const looksLikeAsset = Object.hasOwn(TYPES, extname(path).toLowerCase()) && !path.startsWith('/p/');
      if ((path.startsWith('/assets/') || looksLikeAsset) && path !== '/index.html')
        return c.json({ error: 'not_found', message: 'Not found.' }, 404);
      file = resolve(root, 'index.html');
      found = await isFile(file);
      if (!found) return c.json({ error: 'not_found', message: 'The dashboard is not installed on this server.' }, 404);
    }
    const ext = extname(file).toLowerCase();
    const headers: Record<string, string> = {
      'Content-Type': TYPES[ext] ?? 'application/octet-stream',
      'Content-Security-Policy': DASHBOARD_CSP,
      'Cache-Control':
        ext === '.html'
          ? 'no-cache'
          : path.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=3600',
    };
    const body = c.req.method === 'HEAD' ? null : Bun.file(file);
    return new Response(body, { status: 200, headers });
  };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
