// Unit matrix for the delivery boundary. Each stored subscription kind must
// reach its own transport exactly once with the forwarded payload. No relay
// process, credentials, or push service is used.

import assert from 'node:assert/strict';
import test from 'node:test';

const BASE = {
  verificationCode: null,
  createdAt: 1,
  lastPushAt: null,
  accountLabel: 'synthetic-account',
};
const BODY = {
  '@type': 'StateChange',
  changed: { 'urn:ietf:params:jmap:mail': { Mailbox: '42' } },
};

function recordingTransports() {
  const sent = [];
  const transport = (kind) => ({
    async send(record, payload) {
      sent.push({ kind, record, payload });
      return { ok: true, status: 201, unregistered: false };
    },
  });
  return {
    sent,
    transports: { fcm: transport('fcm'), web: transport('web'), up: transport('up') },
  };
}

test('delivery routes every subscription kind to its transport', async () => {
  const { createDelivery } = await import('../dist/delivery.js');
  const cases = [
    {
      name: 'fcm',
      record: { ...BASE, kind: 'fcm', fcmToken: 'f'.repeat(64) },
    },
    {
      name: 'web',
      record: {
        ...BASE,
        kind: 'web',
        webPush: {
          endpoint: 'https://push.example.com/synthetic',
          keys: { p256dh: 'p', auth: 'a' },
        },
      },
    },
    {
      name: 'up',
      record: { ...BASE, kind: 'up', endpoint: 'https://up.example.com/synthetic', keys: null },
    },
  ];

  for (const c of cases) {
    const { sent, transports } = recordingTransports();
    const delivery = createDelivery(transports);
    assert.deepEqual(
      await delivery.dispatch(c.record, BODY),
      { ok: true, status: 201, unregistered: false },
      c.name,
    );
    assert.equal(sent.length, 1, `${c.name}: transport should be invoked exactly once`);
    assert.equal(sent[0].kind, c.name);
    assert.equal(sent[0].payload.accountLabel, BASE.accountLabel);
    assert.equal('subject' in sent[0].payload, false);
  }
});
