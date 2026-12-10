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

// ForwardablePush is a JMAP push body that carries something to deliver.
export type ForwardablePush = Exclude<JmapPushBody, { '@type': 'PushVerification' }>;

// PushTransport delivers one forward payload to one stored subscription.
// The upstream FCM, Web Push and UnifiedPush senders are the real transports;
// tests inject recording ones.
export interface PushTransport<R extends SubscriptionRecord> {
  send(record: R, payload: ForwardPayload): Promise<DeliveryResult>;
}

export interface Transports {
  fcm: PushTransport<FcmSubscriptionRecord>;
  web: PushTransport<WebSubscriptionRecord>;
  up: PushTransport<UnifiedPushSubscriptionRecord>;
}

// Delivery picks the transport recorded on the subscription and reports the
// push outcome to the caller.
export interface Delivery {
  dispatch(record: SubscriptionRecord, body: ForwardablePush): Promise<DeliveryResult>;
  vapidPublicKey(): string | null;
}

const upstreamTransports: Transports = {
  fcm: {
    async send(record, payload) {
      const timer = fcmDurationSeconds.startTimer();
      try {
        return await sendFcmPush(record, payload);
      } finally {
        timer();
      }
    },
  },
  web: {
    async send(record, payload) {
      const timer = webPushDurationSeconds.startTimer();
      try {
        return await sendWebPush(record, payload);
      } finally {
        timer();
      }
    },
  },
  up: {
    async send(record, payload) {
      const timer = upDurationSeconds.startTimer();
      try {
        return await sendUnifiedPush(record, payload);
      } finally {
        timer();
      }
    },
  },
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
