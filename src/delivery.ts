import { sendFcmPush } from 'bulwark-relay/dist/fcm.js';
import { getVapidPublicKey, sendWebPush } from 'bulwark-relay/dist/webpush.js';
import { sendUnifiedPush } from 'bulwark-relay/dist/unifiedpush.js';
import { toForwardPayload } from 'bulwark-relay/dist/payload.js';
import {
  fcmDurationSeconds,
  webPushDurationSeconds,
  upDurationSeconds,
} from 'bulwark-relay/dist/metrics.js';
import type {
  FcmSubscriptionRecord,
  ForwardPayload,
  JmapPushBody,
  SubscriptionRecord,
  UnifiedPushSubscriptionRecord,
  WebSubscriptionRecord,
} from 'bulwark-relay/dist/types.js';

export interface DeliveryResult {
  ok: boolean;
  status: number;
  unregistered: boolean;
}

export type ForwardablePush = Exclude<JmapPushBody, { '@type': 'PushVerification' }>;

export interface PushTransport<R extends SubscriptionRecord> {
  send(record: R, payload: ForwardPayload): Promise<DeliveryResult>;
}

export interface Transports {
  fcm: PushTransport<FcmSubscriptionRecord>;
  web: PushTransport<WebSubscriptionRecord>;
  up: PushTransport<UnifiedPushSubscriptionRecord>;
}

export interface Delivery {
  dispatch(record: SubscriptionRecord, body: ForwardablePush): Promise<DeliveryResult>;
  vapidPublicKey(): string | null;
}

function timedTransport<R extends SubscriptionRecord>(
  histogram: { startTimer(): () => void },
  send: (record: R, payload: ForwardPayload) => Promise<DeliveryResult>,
): PushTransport<R> {
  return {
    async send(record, payload) {
      const stop = histogram.startTimer();
      try {
        return await send(record, payload);
      } finally {
        stop();
      }
    },
  };
}

const upstreamTransports: Transports = {
  fcm: timedTransport(fcmDurationSeconds, sendFcmPush),
  web: timedTransport(webPushDurationSeconds, sendWebPush),
  up: timedTransport(upDurationSeconds, sendUnifiedPush),
};

export function createDelivery(transports: Transports = upstreamTransports): Delivery {
  return {
    async dispatch(record, body) {
      const payload = toForwardPayload(body, record.accountLabel);
      switch (record.kind) {
        case 'fcm':
          return transports.fcm.send(record, payload);
        case 'web':
          return transports.web.send(record, payload);
        case 'up':
          return transports.up.send(record, payload);
      }
    },
    vapidPublicKey() {
      return getVapidPublicKey();
    },
  };
}
