import type { RequestHandler } from 'express';
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import path from 'path';
import { brotliCompressSync, constants, gzipSync } from 'zlib';

const TYPES: Record<string, string> = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/**
 * Serves the admin's big text files (admin.js about 560 KB, admin.css) compressed: Brotli or gzip, made once per
 * file change and kept in memory, with an ETag so an unchanged file is a tiny 304. Anything else goes on to
 * express.static. Files are re-checked on every request (one stat), so a deploy shows at once.
 */
export function packedStatic(dir: string, files: string[]): RequestHandler {
  const packed = new Map<string, { mtime: number; etag: string; raw: Buffer; br: Buffer; gz: Buffer }>();
  const pack = (name: string) => {
    const file = path.join(dir, name);
    const mtime = statSync(file).mtimeMs;
    const hit = packed.get(name);
    if (hit && hit.mtime === mtime) return hit;
    const raw = readFileSync(file);
    const entry = {
      mtime, raw, etag: `"${createHash('sha1').update(raw).digest('base64url').slice(0, 20)}"`,
      br: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
      gz: gzipSync(raw, { level: 9 }),
    };
    packed.set(name, entry);
    return entry;
  };
  // Make them at start-up so the first admin doesn't wait.
  setImmediate(() => { for (const f of files) try { pack(f); } catch { /* missing file: express.static answers */ } });
  return (req, res, next) => {
    const name = req.path.replace(/^\//, '');
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !files.includes(name)) return next();
    let p;
    try { p = pack(name); } catch { return next(); }
    res.setHeader('Content-Type', TYPES[path.extname(name)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache'); // re-checked each load: a 304 when unchanged
    res.setHeader('ETag', p.etag);
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.headers['if-none-match'] === p.etag) return void res.status(304).end();
    const accept = String(req.headers['accept-encoding'] ?? '');
    const [body, enc] = /\bbr\b/.test(accept) ? [p.br, 'br'] : /\bgzip\b/.test(accept) ? [p.gz, 'gzip'] : [p.raw, ''];
    if (enc) res.setHeader('Content-Encoding', enc);
    res.setHeader('Content-Length', String(body.length));
    if (req.method === 'HEAD') return void res.end();
    res.end(body);
  };
}
