import type http from 'node:http';
import { URL } from 'node:url';
import { logger } from 'bulwark-relay/dist/logger.js';
import {
  registry,
  httpRequestsTotal,
  httpDurationSeconds,
} from 'bulwark-relay/dist/metrics.js';
import type { Subscriptions } from './subscriptions.js';
import { applyCors, sendJson, sendText } from './http.js';

const REPO_URL = 'https://github.com/bulwarkmail/relay';

const LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Bulwark Push Relay</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.55 system-ui, -apple-system, Segoe UI, sans-serif; max-width: 36rem; margin: 4rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.4rem; margin: 0 0 1rem; }
  p { margin: 0 0 1rem; }
  a { color: inherit; }
</style>
</head>
<body>
<h1>Bulwark Push Relay</h1>
<p>When your mail server has something new, this pings your phone. That's the whole job.</p>
<p>It doesn't see the mail. Not the subject, not the sender, not a byte of the body. Just a ping and a push token.</p>
<p>Source: <a href="${REPO_URL}">${REPO_URL}</a></p>
</body>
</html>
`;

export interface AppDeps {
  subscriptions: Subscriptions;
  releaseIdentity?: string;
}

// createRequestHandler routes HTTP requests to the subscription operations
// and the relay's small informational endpoints.
export function createRequestHandler(
  deps: AppDeps,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const { subscriptions, releaseIdentity } = deps;

  return async (req, res) => {
    const started = Date.now();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const { route, rawId } = resolveRoute(method, url.pathname);
    const httpTimer = httpDurationSeconds.startTimer({ method, route });

    applyCors(req, res);
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      httpTimer();
      httpRequestsTotal.inc({ method, route, status: '204' });
      return;
    }

    try {
      if (method === 'GET' && route === '/metrics') {
        await subscriptions.refreshActiveGauge();
        const body = await registry.metrics();
        res.writeHead(200, {
          'content-type': registry.contentType,
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && route === '/api/health') {
        const count = await subscriptions.size();
        return sendJson(res, 200, { ok: true, subscriptions: count, release_identity: releaseIdentity });
      }

      if (method === 'GET' && route === '/') {
        const accept = req.headers.accept ?? '';
        if (accept.includes('application/json') && !accept.includes('text/html')) {
          return sendJson(res, 200, {
            service: 'bulwark-push-relay',
            repo: REPO_URL,
            health: '/api/health',
          });
        }
        return sendText(res, 200, 'text/html; charset=utf-8', LANDING_HTML, 'public, max-age=300');
      }

      if (method === 'POST' && route === '/api/push/register') {
        return await subscriptions.register(req, res);
      }

      if (method === 'POST' && route === '/api/push/register/web') {
        return await subscriptions.registerWeb(req, res);
      }

      if (method === 'GET' && route === '/api/push/vapid-public-key') {
        const key = subscriptions.vapidPublicKey();
        if (!key) {
          return sendJson(res, 503, { error: 'Web Push not configured' });
        }
        return sendJson(res, 200, { publicKey: key });
      }

      if (method === 'DELETE' && route === '/api/push/register/:id' && rawId) {
        return await subscriptions.unregister(decodeURIComponent(rawId), res);
      }

      if (method === 'GET' && route === '/api/push/verify/:id' && rawId) {
        return await subscriptions.verifyPoll(decodeURIComponent(rawId), res);
      }

      if (method === 'GET' && route === '/api/push/active/:id' && rawId) {
        return await subscriptions.activePoll(decodeURIComponent(rawId), res);
      }

      if (method === 'POST' && route === '/api/push/jmap/:id' && rawId) {
        return await subscriptions.jmap(req, decodeURIComponent(rawId), res);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      if (msg === 'Payload too large') {
        return sendJson(res, 413, { error: msg });
      }
      logger.error('relay: handler failed', { method, path: route, error: msg });
      if (!res.headersSent) {
        return sendJson(res, 500, { error: 'Internal server error' });
      }
      res.end();
    } finally {
      httpTimer();
      httpRequestsTotal.inc({ method, route, status: String(res.statusCode) });
      logger.info('relay: request', {
        method,
        path: route,
        status: res.statusCode,
        ms: Date.now() - started,
      });
    }
  };
}

const ID_ROUTES: ReadonlyArray<[prefix: string, route: string]> = [
  ['/api/push/register/', '/api/push/register/:id'],
  ['/api/push/verify/', '/api/push/verify/:id'],
  ['/api/push/active/', '/api/push/active/:id'],
  ['/api/push/jmap/', '/api/push/jmap/:id'],
];

function resolveRoute(method: string, path: string): { route: string; rawId?: string } {
  if (path === '/' || path === '/index.html') return { route: '/' };
  if (path === '/api/health' || path === '/metrics' || path === '/api/push/vapid-public-key') {
    return { route: path };
  }
  if (method === 'POST' && (path === '/api/push/register' || path === '/api/push/register/web')) {
    return { route: path };
  }
  for (const [prefix, route] of ID_ROUTES) {
    if (path.startsWith(prefix)) {
      const rawId = path.slice(prefix.length);
      if (rawId && !rawId.includes('/')) {
        return { route, rawId };
      }
    }
  }
  return { route: 'other' };
}
