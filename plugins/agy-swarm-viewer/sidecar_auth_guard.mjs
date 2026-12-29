/**
 * Fail-closed authentication guard for the child `swarm_board` Node.js sidecar.
 *
 * Loaded via `node --import <path>/sidecar_auth_guard.mjs` before Antigravity's
 * unmodified `swarm_board/main.mjs`. Wraps `http.Server.prototype.emit` so EVERY
 * incoming request (including all GET/HEAD routes like `/api/swarm`, `/api/swarm/raw`,
 * `/api/swarm/messages`, `/api/frame`, and `/`) MUST present the per-instance 256-bit
 * `X-Bridge-Sidecar-Token` header minted by `server.py`.
 *
 * Zero modifications are made to Antigravity's `swarm_board` or `sidecar_sdk` files.
 */

import http from 'node:http';
import crypto from 'node:crypto';

const rawToken = String(process.env.AGY_SWARM_SIDECAR_TOKEN || '');
delete process.env.AGY_SWARM_SIDECAR_TOKEN;

const expectedBuf = Buffer.from(rawToken, 'utf8');
if (expectedBuf.length < 16) {
  console.error('[sidecar-auth-guard] missing or weak AGY_SWARM_SIDECAR_TOKEN; refusing to start');
  process.exit(2);
}

const origEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function guardedEmit(event, ...args) {
  if (event === 'request') {
    const [req, res] = args;
    const hdr = req && req.headers ? req.headers['x-bridge-sidecar-token'] : '';
    const provided = Array.isArray(hdr) ? String(hdr[0] || '') : String(hdr || '');
    const providedBuf = Buffer.from(provided, 'utf8');
    const authed =
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf);
    if (!authed) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(JSON.stringify({ error: 'unauthorized sidecar request' }));
      return true;
    }

    const method = String((req && req.method) || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'GET, HEAD',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(JSON.stringify({ error: 'method not allowed on read-only sidecar' }));
      return true;
    }

    const pathname = String((req && req.url) || '/').split('?')[0];
    if (pathname.startsWith('/_sidecar/')) {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(JSON.stringify({ error: 'sidecar RPC endpoints disabled' }));
      return true;
    }
  }
  return origEmit.call(this, event, ...args);
};
