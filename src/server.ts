import http from 'node:http';
import { URL } from 'node:url';
import { logger } from 'bulwark-relay/dist/logger.js';
import { subscriptionStore } from 'bulwark-relay/dist/store.js';
import { sendFcmPush } from 'bulwark-relay/dist/fcm.js';
import { getVapidPublicKey, sendWebPush } from 'bulwark-relay/dist/webpush.js';
import { sendUnifiedPush } from 'bulwark-relay/dist/unifiedpush.js';
import { isForwardableBody, toForwardPayload } from 'bulwark-relay/dist/payload.js';
import {
  isValidFcmToken,
  isValidSubscriptionId,
  isValidWebPushSubscription,
} from 'bulwark-relay/dist/validation.js';
import type {
  FcmSubscriptionRecord,
  JmapPushBody,
  SubscriptionRecord,
  WebSubscriptionRecord,
} from 'bulwark-relay/dist/types.js';
import {
  registry,
  httpRequestsTotal,
  httpDurationSeconds,
  subscriptionsRegistered,
  subscriptionsUnregistered,
  subscriptionsActive,
  pushesReceived,
  pushesForwarded,
  fcmDurationSeconds,
  webPushDurationSeconds,
  upDurationSeconds,
} from 'bulwark-relay/dist/metrics.js';

const PORT = Number(process.env.PORT ?? 3003);
const HOST = process.env.HOST ?? '0.0.0.0';
const MAX_BODY_BYTES = 64 * 1024;
const REPO_URL = 'https://github.com/bulwarkmail/relay';

// Give a new subscription time to verify and receive a push. During
// that window, another device can recognize setup in progress and keep it.
const ACTIVE_GRACE_MS = 10 * 60 * 1000;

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

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(undefined);
      }
    });
    req.on('error', reject);
  });
}

// Browser requests can come from any Bulwark origin. These CORS headers
// allow cross-origin requests without cookies or other browser credentials.
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

function applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!req.headers.origin) return;
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function saveSubscription(
  subscriptionId: string,
  accountLabel: unknown,
  transport:
    | Pick<FcmSubscriptionRecord, 'kind' | 'fcmToken'>
    | Pick<WebSubscriptionRecord, 'kind' | 'webPush'>,
): Promise<void> {
  const existing = await subscriptionStore.get(subscriptionId);
  // Clear the old code so /verify returns null until Stalwart sends a new
  // one. A client reusing a live JMAP subscription skips polling.
  const base = {
    verificationCode: null,
    createdAt: existing?.createdAt ?? Date.now(),
    lastPushAt: existing?.lastPushAt ?? null,
    accountLabel:
      typeof accountLabel === 'string' ? accountLabel.slice(0, 120) : undefined,
  };
  await subscriptionStore.put(subscriptionId, { ...transport, ...base });
  subscriptionsRegistered.inc({ transport: transport.kind });
  await refreshActiveGauge();
}

async function handleRegister(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = (await readJson(req)) as
    | { subscriptionId?: unknown; fcmToken?: unknown; accountLabel?: unknown }
    | null
    | undefined;
  if (!body || typeof body !== 'object') {
    return sendJson(res, 400, { error: 'Invalid JSON' });
  }
  const { subscriptionId, fcmToken, accountLabel } = body;
  if (!isValidSubscriptionId(subscriptionId)) {
    return sendJson(res, 400, { error: 'Invalid subscriptionId' });
  }
  if (!isValidFcmToken(fcmToken)) {
    return sendJson(res, 400, { error: 'Invalid fcmToken' });
  }

  await saveSubscription(subscriptionId, accountLabel, { kind: 'fcm', fcmToken });
  return sendJson(res, 200, { ok: true });
}

async function handleRegisterWeb(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  // Require VAPID before storing a Web Push subscription. Without it,
  // the relay cannot send browser notifications.
  if (!getVapidPublicKey()) {
    return sendJson(res, 503, { error: 'Web Push not configured' });
  }
  const body = (await readJson(req)) as
    | {
        subscriptionId?: unknown;
        subscription?: unknown;
        accountLabel?: unknown;
      }
    | null
    | undefined;
  if (!body || typeof body !== 'object') {
    return sendJson(res, 400, { error: 'Invalid JSON' });
  }
  const { subscriptionId, subscription, accountLabel } = body;
  if (!isValidSubscriptionId(subscriptionId)) {
    return sendJson(res, 400, { error: 'Invalid subscriptionId' });
  }
  if (!isValidWebPushSubscription(subscription)) {
    return sendJson(res, 400, { error: 'Invalid subscription' });
  }

  await saveSubscription(subscriptionId, accountLabel, {
    kind: 'web',
    webPush: subscription,
  });
  return sendJson(res, 200, { ok: true });
}

async function handleUnregister(
  id: string,
  res: http.ServerResponse,
): Promise<void> {
  if (!isValidSubscriptionId(id)) {
    return sendJson(res, 400, { error: 'Invalid subscriptionId' });
  }
  // Look up the record before deleting so we can attribute the unregister to
  // the right transport in metrics.
  const existing = await subscriptionStore.get(id);
  await subscriptionStore.delete(id);
  subscriptionsUnregistered.inc({
    reason: 'client',
    transport: existing?.kind ?? 'unknown',
  });
  await refreshActiveGauge();
  return sendJson(res, 200, { ok: true });
}

async function handleVerifyPoll(
  id: string,
  res: http.ServerResponse,
): Promise<void> {
  if (!isValidSubscriptionId(id)) {
    return sendJson(res, 400, { error: 'Invalid subscriptionId' });
  }
  const record = await subscriptionStore.get(id);
  if (!record) {
    return sendJson(res, 404, { error: 'Unknown subscription' });
  }
  return sendJson(res, 200, { verificationCode: record.verificationCode ?? null });
}

// Clients use this probe during setup. A known subscription counts as
// active if it is still in the grace period or the relay has attempted a
// push for it. The recorded attempt gives no delivery receipt.
// A 404 tells the client to leave the subscription alone. It could belong
// to another relay or a different mail client.
async function handleActivePoll(
  id: string,
  res: http.ServerResponse,
): Promise<void> {
  if (!isValidSubscriptionId(id)) {
    return sendJson(res, 400, { error: 'Invalid subscriptionId' });
  }
  const record = await subscriptionStore.get(id);
  if (!record) {
    return sendJson(res, 404, { error: 'Unknown subscription' });
  }
  const active =
    record.lastPushAt != null || Date.now() - record.createdAt < ACTIVE_GRACE_MS;
  return sendJson(res, 200, { active });
}

async function handleJmap(
  req: http.IncomingMessage,
  id: string,
  res: http.ServerResponse,
): Promise<void> {
  if (!isValidSubscriptionId(id)) {
    return sendJson(res, 400, { error: 'Invalid subscriptionId' });
  }

  const record = await subscriptionStore.get(id);
  if (!record) {
    return sendJson(res, 404, { error: 'Unknown subscription' });
  }

  const body = (await readJson(req)) as JmapPushBody | null | undefined;
  if (!body || typeof body !== 'object' || typeof body['@type'] !== 'string') {
    return sendJson(res, 400, { error: 'Invalid JMAP push body' });
  }

  if (body['@type'] === 'PushVerification') {
    pushesReceived.inc({ type: 'PushVerification' });
    record.verificationCode = body.verificationCode;
    await subscriptionStore.put(id, record);
    return sendJson(res, 200, { ok: true });
  }

  if (isForwardableBody(body)) {
    pushesReceived.inc({ type: body['@type'] });
    const result = await dispatch(record, body);
    let outcome: 'ok' | 'unregistered' | 'http-4xx' | 'http-5xx' | 'fail';
    if (result.unregistered) outcome = 'unregistered';
    else if (result.ok) outcome = 'ok';
    else if (result.status >= 500) outcome = 'http-5xx';
    else if (result.status >= 400) outcome = 'http-4xx';
    else outcome = 'fail';
    pushesForwarded.inc({ result: outcome, transport: record.kind });
    if (record.kind === 'web' && !result.ok) {
      const { status } = result;
      logger.warn('relay: Web Push delivery failed', {
        outcome,
        providerStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      });
    }
    record.lastPushAt = Date.now();
    await subscriptionStore.put(id, record);
    if (result.unregistered) {
      await subscriptionStore.delete(id);
      subscriptionsUnregistered.inc({
        reason: record.kind === 'fcm'
          ? 'fcm-unregistered'
          : record.kind === 'up' ? 'unifiedpush-gone' : 'webpush-gone',
        transport: record.kind,
      });
      await refreshActiveGauge();
    }
    return sendJson(res, 200, { ok: result.ok });
  }

  return sendJson(res, 400, { error: 'Unsupported JMAP push type' });
}

async function dispatch(
  record: SubscriptionRecord,
  body: Exclude<JmapPushBody, { '@type': 'PushVerification' }>,
): Promise<{ ok: boolean; status: number; unregistered: boolean }> {
  const payload = toForwardPayload(body, record.accountLabel);
  const timer = (
    record.kind === 'fcm'
      ? fcmDurationSeconds
      : record.kind === 'up'
        ? upDurationSeconds
        : webPushDurationSeconds
  ).startTimer();
  try {
    if (record.kind === 'fcm') return await sendFcmPush(record, payload);
    if (record.kind === 'up') return await sendUnifiedPush(record, payload);
    return await sendWebPush(record, payload);
  } finally {
    timer();
  }
}

async function refreshActiveGauge(): Promise<void> {
  const counts = await subscriptionStore.sizeByKind();
  subscriptionsActive.set({ transport: 'fcm' }, counts.fcm);
  subscriptionsActive.set({ transport: 'web' }, counts.web);
  subscriptionsActive.set({ transport: 'up' }, counts.up);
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

const releaseIdentity = /^[0-9a-f]{40}-[0-9a-f]{16}$/.test(process.env.COMAIL_RELEASE_IDENTITY ?? "")
  ? process.env.COMAIL_RELEASE_IDENTITY
  : undefined;

const server = http.createServer(async (req, res) => {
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
      await refreshActiveGauge();
      const body = await registry.metrics();
      res.writeHead(200, {
        'content-type': registry.contentType,
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (method === 'GET' && route === '/api/health') {
      const count = await subscriptionStore.size();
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
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(LANDING_HTML),
        'cache-control': 'public, max-age=300',
      });
      res.end(LANDING_HTML);
      return;
    }

    if (method === 'POST' && route === '/api/push/register') {
      return await handleRegister(req, res);
    }

    if (method === 'POST' && route === '/api/push/register/web') {
      return await handleRegisterWeb(req, res);
    }

    if (method === 'GET' && route === '/api/push/vapid-public-key') {
      const key = getVapidPublicKey();
      if (!key) {
        return sendJson(res, 503, { error: 'Web Push not configured' });
      }
      return sendJson(res, 200, { publicKey: key });
    }

    if (method === 'DELETE' && route === '/api/push/register/:id' && rawId) {
      return await handleUnregister(decodeURIComponent(rawId), res);
    }

    if (method === 'GET' && route === '/api/push/verify/:id' && rawId) {
      return await handleVerifyPoll(decodeURIComponent(rawId), res);
    }

    if (method === 'GET' && route === '/api/push/active/:id' && rawId) {
      return await handleActivePoll(decodeURIComponent(rawId), res);
    }

    if (method === 'POST' && route === '/api/push/jmap/:id' && rawId) {
      return await handleJmap(req, decodeURIComponent(rawId), res);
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
});

server.listen(PORT, HOST, () => {
  // Report the bound address so a PORT=0 start exposes the assigned port.
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : PORT;
  logger.info('relay: listening', { host: HOST, port: boundPort });
});

const shutdown = (signal: string) => {
  logger.info('relay: shutting down', { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
