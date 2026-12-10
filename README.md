# comail-push-relay

Push Relay accepts JMAP push events over HTTP and forwards wake-up notifications to mobile apps and browsers. Pinned [Bulwark Relay](https://github.com/bulwarkmail/relay) handles storage, validation, push delivery, metrics, and logging; this adapter serves the HTTP routes and reports release identity on `/api/health`.

Pushes carry only opaque state references or message IDs. Clients fetch mail over their own JMAP sessions, and the relay stores no user identity, server URL, or mail content.

## Run locally

Requires Node.js 20+ (CI uses 22.23.4):

```sh
npm ci --ignore-scripts
npm run build
HOST=127.0.0.1 npm start
```

Check health:

```sh
curl -fsS http://127.0.0.1:3003/api/health
```

The server starts and passes tests without push credentials. For live FCM delivery, set `FCM_SERVICE_ACCOUNT_JSON` or write `$PUSH_DATA_DIR/fcm-service-account.json` (default `./data/fcm-service-account.json`).

## Run in Docker

`docker-compose.yml` mounts `./data` and joins the external `bulwark` network (`docker network create bulwark` first if needed):

```sh
mkdir -p data
docker compose up -d
```

## Test

```sh
npm test
```

Compiles the upstream package and adapter, then runs upstream, unit, and component tests without credentials. See [docs/testing.md](docs/testing.md) for targeted commands.

## HTTP contract

| Method | Path | Behavior |
| --- | --- | --- |
| `POST` | `/api/push/register` | Store an FCM token for an opaque `subscriptionId` |
| `POST` | `/api/push/register/web` | Store a Web Push subscription (`endpoint` + `keys`) for `subscriptionId` (`503` without VAPID) |
| `DELETE` | `/api/push/register/:id` | Delete a stored subscription |
| `GET` | `/api/push/verify/:id` | Poll the latest JMAP `PushVerification` code (`404` if unknown) |
| `GET` | `/api/push/active/:id` | Report `{ active }` (`true` within 10 minutes of registration or after any push attempt; `404` if unknown) |
| `POST` | `/api/push/jmap/:id` | Accept `PushVerification`, `StateChange`, or `EmailPush` and forward via the stored transport |
| `GET` | `/api/push/vapid-public-key` | Return `{ publicKey }` for browser Web Push registration |
| `GET` | `/api/health` | Return `{ ok, subscriptions, release_identity }` |
| `GET` | `/metrics` | Export Prometheus request, subscription, and delivery metrics |

Each `subscriptionId` stores the transport target, optional verification code, optional `accountLabel` (up to 120 chars), and timestamps. Subscriptions idle past 90 days are evicted. Logs record route templates instead of raw subscription IDs or push endpoints.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3003` | HTTP listen port (`0` picks an ephemeral port) |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `PUSH_DATA_DIR` | `./data` | Directory for `subscriptions.json` and default FCM credentials |
| `FCM_SERVICE_ACCOUNT_JSON` | unset | Inline JSON or path to Firebase service account JSON |
| `VAPID_PUBLIC_KEY` | unset | Base64url P-256 public key (`npx web-push generate-vapid-keys`) |
| `VAPID_PRIVATE_KEY` | unset | Matching VAPID private key; Web Push is disabled if either key is unset |
| `VAPID_SUBJECT` | `mailto:postmaster@localhost` | `mailto:` or `https:` operator contact URL (RFC 8292) |
| `COMAIL_RELEASE_IDENTITY` | unset | Optional `<40-hex>-<16-hex>` release identifier reported by `/api/health` |

## Releases

Update the immutable upstream commit URL in `package.json` and `package-lock.json` together, then run `npm test`.

On `main`, CI publishes a prerelease (`release.tar.gz` and `release.sha256`) when Conventional Commits bump the version, or via manual **Test and publish push relay** dispatch for a maintenance patch. `comail-infra` deploys and rolls back retained releases.

## License and contributing

GNU AGPL v3.0 only ([LICENSE](LICENSE)). See [CONTRIBUTING.md](CONTRIBUTING.md), [AI_POLICY.md](AI_POLICY.md), and [SECURITY.md](SECURITY.md).
