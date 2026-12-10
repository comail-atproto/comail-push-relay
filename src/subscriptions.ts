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
import type { Delivery } from './delivery.js';
import { readJson, sendJson } from './http.js';

// SubscriptionStore is the persistence the relay needs. The upstream
// subscriptionStore implements it; tests can supply a recording fake.
export interface SubscriptionStore {
  get(id: string): Promise<SubscriptionRecord | null>;
  put(id: string, record: SubscriptionRecord): Promise<void>;
  delete(id: string): Promise<void>;
  size(): Promise<number>;
  sizeByKind(): Promise<{ fcm: number; web: number; up: number }>;
}

// A new subscription stays active for a grace window so a second device can
// recognize setup in progress and keep it.
const ACTIVE_GRACE_MS = 10 * 60 * 1000;

export interface SubscriptionDeps {
  store: SubscriptionStore;
  delivery: Delivery;
  now?: () => number;
}

// Subscriptions owns the push-subscription routes: register, unregister,
// verify/active polls, and JMAP push handling.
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

  private async saveSubscription(
    subscriptionId: string,
    accountLabel: unknown,
    transport:
      | Pick<FcmSubscriptionRecord, 'kind' | 'fcmToken'>
      | Pick<WebSubscriptionRecord, 'kind' | 'webPush'>,
  ): Promise<void> {
    const existing = await this.store.get(subscriptionId);
    // Clear the old code so /verify returns null until Stalwart sends a new
    // one. A client reusing a live JMAP subscription skips polling.
    const base = {
      verificationCode: null,
      createdAt: existing?.createdAt ?? this.now(),
      lastPushAt: existing?.lastPushAt ?? null,
      accountLabel:
        typeof accountLabel === 'string' ? accountLabel.slice(0, 120) : undefined,
    };
    await this.store.put(subscriptionId, { ...transport, ...base });
    subscriptionsRegistered.inc({ transport: transport.kind });
    await this.refreshActiveGauge();
  }

  // Refresh the active-subscriptions gauge by counting per-transport. Called
  // after every register/unregister and on every /metrics scrape so the gauge
  // stays consistent with the on-disk state.
  async refreshActiveGauge(): Promise<void> {
    const counts = await this.store.sizeByKind();
    subscriptionsActive.set({ transport: 'fcm' }, counts.fcm);
    subscriptionsActive.set({ transport: 'web' }, counts.web);
    subscriptionsActive.set({ transport: 'up' }, counts.up);
  }

  async register(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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

    await this.saveSubscription(subscriptionId, accountLabel, { kind: 'fcm', fcmToken });
    return sendJson(res, 200, { ok: true });
  }

  async registerWeb(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Require VAPID before storing a Web Push subscription. Without it,
    // the relay cannot send browser notifications.
    if (!this.delivery.vapidPublicKey()) {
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

    await this.saveSubscription(subscriptionId, accountLabel, {
      kind: 'web',
      webPush: subscription,
    });
    return sendJson(res, 200, { ok: true });
  }

  async unregister(id: string, res: http.ServerResponse): Promise<void> {
    if (!isValidSubscriptionId(id)) {
      return sendJson(res, 400, { error: 'Invalid subscriptionId' });
    }
    // Look up the record before deleting so we can attribute the unregister to
    // the right transport in metrics.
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
    if (!isValidSubscriptionId(id)) {
      return sendJson(res, 400, { error: 'Invalid subscriptionId' });
    }
    const record = await this.store.get(id);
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
  async activePoll(id: string, res: http.ServerResponse): Promise<void> {
    if (!isValidSubscriptionId(id)) {
      return sendJson(res, 400, { error: 'Invalid subscriptionId' });
    }
    const record = await this.store.get(id);
    if (!record) {
      return sendJson(res, 404, { error: 'Unknown subscription' });
    }
    const active =
      record.lastPushAt != null || this.now() - record.createdAt < ACTIVE_GRACE_MS;
    return sendJson(res, 200, { active });
  }

  async jmap(
    req: http.IncomingMessage,
    id: string,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!isValidSubscriptionId(id)) {
      return sendJson(res, 400, { error: 'Invalid subscriptionId' });
    }

    const record = await this.store.get(id);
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
      await this.store.put(id, record);
      return sendJson(res, 200, { ok: true });
    }

    if (isForwardableBody(body)) {
      pushesReceived.inc({ type: body['@type'] });
      const result = await this.delivery.dispatch(record, body);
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
      record.lastPushAt = this.now();
      await this.store.put(id, record);
      if (result.unregistered) {
        await this.store.delete(id);
        subscriptionsUnregistered.inc({
          reason: record.kind === 'fcm'
            ? 'fcm-unregistered'
            : record.kind === 'up' ? 'unifiedpush-gone' : 'webpush-gone',
          transport: record.kind,
        });
        await this.refreshActiveGauge();
      }
      return sendJson(res, 200, { ok: result.ok });
    }

    return sendJson(res, 400, { error: 'Unsupported JMAP push type' });
  }
}
