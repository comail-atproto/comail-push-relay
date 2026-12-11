import type http from 'node:http';
import { logger } from 'bulwark-relay/dist/logger.js';
import { isForwardableBody } from 'bulwark-relay/dist/payload.js';
import {
  isValidFcmToken,
  isValidSubscriptionId,
  isValidWebPushSubscription,
} from 'bulwark-relay/dist/validation.js';
import {
  pushesForwarded,
  pushesReceived,
  subscriptionsActive,
  subscriptionsRegistered,
  subscriptionsUnregistered,
} from 'bulwark-relay/dist/metrics.js';
import type {
  FcmSubscriptionRecord,
  JmapPushBody,
  SubscriptionRecord,
  WebSubscriptionRecord,
} from 'bulwark-relay/dist/types.js';
import type { Delivery, DeliveryResult } from './delivery.js';
import { readJson, sendJson } from './http.js';

export interface SubscriptionStore {
  get(id: string): Promise<SubscriptionRecord | null>;
  put(id: string, record: SubscriptionRecord): Promise<void>;
  delete(id: string): Promise<void>;
  size(): Promise<number>;
  sizeByKind(): Promise<{ fcm: number; web: number; up: number }>;
}

const ACTIVE_GRACE_MS = 10 * 60 * 1000;

const UNREGISTERED_REASON: Record<SubscriptionRecord['kind'], string> = {
  fcm: 'fcm-unregistered',
  up: 'unifiedpush-gone',
  web: 'webpush-gone',
};

function forwardOutcome(result: DeliveryResult): 'ok' | 'unregistered' | 'http-4xx' | 'http-5xx' | 'fail' {
  if (result.unregistered) return 'unregistered';
  if (result.ok) return 'ok';
  if (result.status >= 500) return 'http-5xx';
  if (result.status >= 400) return 'http-4xx';
  return 'fail';
}

export interface SubscriptionDeps {
  store: SubscriptionStore;
  delivery: Delivery;
  now?: () => number;
}

export class Subscriptions {
  private readonly store: SubscriptionStore;
  private readonly delivery: Delivery;
  private readonly now: () => number;

  constructor(deps: SubscriptionDeps) {
    this.store = deps.store;
    this.delivery = deps.delivery;
    this.now = deps.now ?? Date.now;
  }

  async size(): Promise<number> {
    return this.store.size();
  }

  vapidPublicKey(): string | null {
    return this.delivery.vapidPublicKey();
  }

  private async readRegistration(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<{ subscriptionId: string; body: Record<string, unknown> } | null> {
    const body = await readJson(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { error: 'Invalid JSON' });
      return null;
    }
    const record = body as Record<string, unknown>;
    if (!isValidSubscriptionId(record.subscriptionId)) {
      sendJson(res, 400, { error: 'Invalid subscriptionId' });
      return null;
    }
    return { subscriptionId: record.subscriptionId, body: record };
  }

  private async loadSubscription(
    id: string,
    res: http.ServerResponse,
  ): Promise<SubscriptionRecord | null> {
    if (!isValidSubscriptionId(id)) {
      sendJson(res, 400, { error: 'Invalid subscriptionId' });
      return null;
    }
    const record = await this.store.get(id);
    if (!record) {
      sendJson(res, 404, { error: 'Unknown subscription' });
      return null;
    }
    return record;
  }

  private async saveSubscription(
    subscriptionId: string,
    accountLabel: unknown,
    transport:
      | Pick<FcmSubscriptionRecord, 'kind' | 'fcmToken'>
      | Pick<WebSubscriptionRecord, 'kind' | 'webPush'>,
  ): Promise<void> {
    const existing = await this.store.get(subscriptionId);
    // Clear verificationCode so /verify returns null until Stalwart posts a new challenge.
    await this.store.put(subscriptionId, {
      ...transport,
      verificationCode: null,
      createdAt: existing?.createdAt ?? this.now(),
      lastPushAt: existing?.lastPushAt ?? null,
      accountLabel: typeof accountLabel === 'string' ? accountLabel.slice(0, 120) : undefined,
    });
    subscriptionsRegistered.inc({ transport: transport.kind });
    await this.refreshActiveGauge();
  }

  async refreshActiveGauge(): Promise<void> {
    for (const [transport, count] of Object.entries(await this.store.sizeByKind())) {
      subscriptionsActive.set({ transport }, count);
    }
  }

  async register(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsed = await this.readRegistration(req, res);
    if (!parsed) return;
    const { fcmToken, accountLabel } = parsed.body;
    if (!isValidFcmToken(fcmToken)) {
      return sendJson(res, 400, { error: 'Invalid fcmToken' });
    }
    await this.saveSubscription(parsed.subscriptionId, accountLabel, { kind: 'fcm', fcmToken });
    return sendJson(res, 200, { ok: true });
  }

  async registerWeb(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.delivery.vapidPublicKey()) {
      return sendJson(res, 503, { error: 'Web Push not configured' });
    }
    const parsed = await this.readRegistration(req, res);
    if (!parsed) return;
    const { subscription, accountLabel } = parsed.body;
    if (!isValidWebPushSubscription(subscription)) {
      return sendJson(res, 400, { error: 'Invalid subscription' });
    }
    await this.saveSubscription(parsed.subscriptionId, accountLabel, {
      kind: 'web',
      webPush: subscription,
    });
    return sendJson(res, 200, { ok: true });
  }

  async unregister(id: string, res: http.ServerResponse): Promise<void> {
    if (!isValidSubscriptionId(id)) {
      return sendJson(res, 400, { error: 'Invalid subscriptionId' });
    }
    const existing = await this.store.get(id);
    await this.store.delete(id);
    subscriptionsUnregistered.inc({
      reason: 'client',
      transport: existing?.kind ?? 'unknown',
    });
    await this.refreshActiveGauge();
    return sendJson(res, 200, { ok: true });
  }

  async verifyPoll(id: string, res: http.ServerResponse): Promise<void> {
    const record = await this.loadSubscription(id, res);
    if (!record) return;
    return sendJson(res, 200, { verificationCode: record.verificationCode ?? null });
  }

  // Active within ACTIVE_GRACE_MS or after a push attempt; 404 tells clients not to delete foreign subscriptions.
  async activePoll(id: string, res: http.ServerResponse): Promise<void> {
    const record = await this.loadSubscription(id, res);
    if (!record) return;
    const active = record.lastPushAt != null || this.now() - record.createdAt < ACTIVE_GRACE_MS;
    return sendJson(res, 200, { active });
  }

  async jmap(req: http.IncomingMessage, id: string, res: http.ServerResponse): Promise<void> {
    const record = await this.loadSubscription(id, res);
    if (!record) return;

    const body = (await readJson(req)) as JmapPushBody | null | undefined;
    if (!body || typeof body !== 'object' || typeof body['@type'] !== 'string') {
      return sendJson(res, 400, { error: 'Invalid JMAP push body' });
    }

    if (body['@type'] === 'PushVerification') {
      pushesReceived.inc({ type: 'PushVerification' });
      record.verificationCode = body.verificationCode;
      await this.store.put(id, record);
      return sendJson(res, 200, { ok: true });
    }

    if (!isForwardableBody(body)) {
      return sendJson(res, 400, { error: 'Unsupported JMAP push type' });
    }

    pushesReceived.inc({ type: body['@type'] });
    const result = await this.delivery.dispatch(record, body);
    const outcome = forwardOutcome(result);
    pushesForwarded.inc({ result: outcome, transport: record.kind });
    if (record.kind === 'web' && !result.ok) {
      const { status } = result;
      logger.warn('relay: Web Push delivery failed', {
        outcome,
        providerStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      });
    }
    record.lastPushAt = this.now();
    await this.store.put(id, record);
    if (result.unregistered) {
      await this.store.delete(id);
      subscriptionsUnregistered.inc({
        reason: UNREGISTERED_REASON[record.kind],
        transport: record.kind,
      });
      await this.refreshActiveGauge();
    }
    return sendJson(res, 200, { ok: result.ok });
  }
}
