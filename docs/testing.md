# Testing

Every test command builds the relay first. Pick the smallest suite that covers
your change.

## Layers

| Layer | Selection | Covers |
| --- | --- | --- |
| Unit | `npm run test:unit` | Web Push transport/error matrix against an injected recording transport, and delivery routing across FCM, Web Push, and UnifiedPush. In-process, no credentials. |
| Component | `npm run test:component` | The real relay process against a temporary store: readiness, subscription lifecycle, registration validation, and privacy-safe delivery logs. |
| All | `npm test` | The upstream relay suite and `node --test test/*.test.mjs`. |

## Prerequisites

```sh
npm ci --ignore-scripts   # first checkout
npm run build             # tsc; the selections also build
```

Node >= 20.

## Determinism

Each component test starts a relay on `PORT=0` and waits for the address in the
startup log. The OS picks the port when the server binds. Each test also gets a
fresh temporary `PUSH_DATA_DIR`. The helper removes only directories it creates.

The helper clears inherited `VAPID_*`, `FCM_SERVICE_ACCOUNT_JSON`,
`COMAIL_RELEASE_IDENTITY`, and `PUSH_DATA_DIR` settings. Tests that need
synthetic configuration supply it explicitly. Health requests have a deadline
set by `AbortSignal.timeout`.

The relay reads VAPID keys once per module instance. The Node test runner runs
`test/transport-unconfigured.test.mjs` in its own process so it can exercise
missing keys independently of the configured transport tests.

## Failure artifacts

Use the command's exit status to determine whether it passed. If the relay
fails to start, exits early, or never becomes ready, the test reports the exit
code or signal when available and includes the end of the child process log.

## Live scope

You can run every suite without push credentials or access to FCM or APNs.

## Runtime checks

Run `npm run test:component` to check that a local relay starts with a fresh
store and omits `release_identity` when no release is configured. This checks
local readiness only. To check a relay you start yourself, follow the
[local setup in the README](../README.md#run-locally).
