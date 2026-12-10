# Testing

Every test script runs `npm run build` (`tsc`) first.

## Suites

| Suite | Command | Scope |
| --- | --- | --- |
| Unit | `npm run test:unit` | Web Push transport/error matrix and delivery routing across FCM, Web Push, and UnifiedPush against injected recording transports (in-process, no credentials). |
| Component | `npm run test:component` | Real relay child process on `PORT=0` against a temporary store: readiness, subscription lifecycle, registration validation, and redacted logs. |
| All | `npm test` | Upstream `bulwark-relay` tests plus `node --test test/*.test.mjs`. |

## Setup

Requires Node `>= 20` and zero live FCM, APNs, or VAPID credentials:

```sh
npm ci --ignore-scripts
npm test
```

## Isolation and failure output

Component tests bind `PORT=0` with a fresh temporary `PUSH_DATA_DIR` and strip inherited `VAPID_*`, `FCM_SERVICE_ACCOUNT_JSON`, `COMAIL_RELEASE_IDENTITY`, and `PUSH_DATA_DIR` variables. `test/transport-unconfigured.test.mjs` runs in its own Node test worker process because VAPID keys load once per module instance.

Startup timeouts or early exits report the child exit code or signal and tail the captured relay log. For manual local runs, see [README.md](../README.md#run-locally).
