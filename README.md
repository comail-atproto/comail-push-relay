# comail-push-relay

Push Relay accepts JMAP push events over HTTP and forwards wake-up notifications
to mobile apps and browsers. The pinned
[Bulwark Relay](https://github.com/bulwarkmail/relay) dependency provides
subscription storage, validation, push delivery, metrics, and logging; this
adapter exposes the HTTP routes and reports release identity on `/api/health`.

Pushes carry only opaque state references or message IDs. Clients fetch mail
directly through their own JMAP sessions, and the relay stores no user identity,
server URL, or mail content.

## Run locally

Requires Node.js 20 or later (CI uses Node.js 22.23.4):

```sh
npm ci --ignore-scripts
npm run build
HOST=127.0.0.1 npm start
```

Check health in another terminal:

```sh
curl -fsS http://127.0.0.1:3003/api/health
```

No push credentials are required to start or test the server. For live FCM
delivery, set `FCM_SERVICE_ACCOUNT_JSON` or place the service account file at
`$PUSH_DATA_DIR/fcm-service-account.json` (default
`./data/fcm-service-account.json`).

## Run in Docker

`docker-compose.yml` mounts `./data` and attaches to an external `bulwark`
Docker network (`docker network create bulwark` if it does not exist yet):

```sh
mkdir -p data
docker compose up -d
```

## Test

```sh
npm test
```

`npm test` compiles the upstream package and adapter, runs upstream's tests, and
runs the local unit and component suites without credentials. See
[docs/testing.md](docs/testing.md) for targeted commands (`npm run test:unit`,
`npm run test:component`).

## HTTP contract

| Method | Path | Behavior |
| --- | --- | --- |
| `POST` | `/api/push/register` | Store an FCM token against an opaque `subscriptionId` |
| `POST` | `/api/push/register/web` | Store a Web Push subscription (`endpoint` + `keys`) against `subscriptionId` (`503` when VAPID is unconfigured) |
| `DELETE` | `/api/push/register/:id` | Delete a stored subscription |
| `GET` | `/api/push/verify/:id` | Poll for the latest JMAP `PushVerification` code (`404` if unknown) |
| `GET` | `/api/push/active/:id` | Report `{ active }` (`true` within 10 minutes of registration or after any push attempt; `404` if unknown) |
| `POST` | `/api/push/jmap/:id` | Accept `PushVerification`, `StateChange`, or `EmailPush` from a JMAP server and forward via the stored transport |
| `GET` | `/api/push/vapid-public-key` | Return `{ publicKey }` for browser Web Push registration |
| `GET` | `/api/health` | Return `{ ok, subscriptions, release_identity }` |
| `GET` | `/metrics` | Export Prometheus request, subscription, and delivery metrics |

Each `subscriptionId` stores the transport target, an optional verification
code, an optional `accountLabel` (up to 120 characters), and timestamps.
Subscriptions idle for more than 90 days are evicted automatically. Request
logs and error logs record normalized route patterns rather than raw
subscription IDs or push endpoints.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3003` | HTTP listen port (`0` binds an ephemeral port) |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `PUSH_DATA_DIR` | `./data` | Directory for `subscriptions.json` and default FCM credentials |
| `FCM_SERVICE_ACCOUNT_JSON` | unset | Inline JSON or path to Firebase service account JSON |
| `VAPID_PUBLIC_KEY` | unset | Base64url P-256 public key (`npx web-push generate-vapid-keys`) |
| `VAPID_PRIVATE_KEY` | unset | Matching VAPID private key; Web Push stays disabled if either key is unset |
| `VAPID_SUBJECT` | `mailto:postmaster@localhost` | `mailto:` or `https:` operator contact URL (RFC 8292) |
| `COMAIL_RELEASE_IDENTITY` | unset | Optional `<40-hex>-<16-hex>` release identifier reported by `/api/health` |

## Releases

To bump the upstream dependency, update the immutable archive commit URL in
`package.json` and `package-lock.json` together and run `npm test`.

On `main`, CI publishes a versioned prerelease (`release.tar.gz` and
`release.sha256`) whenever Conventional Commits require a version bump. You can
also trigger **Test and publish push relay** manually on `main` to cut a
maintenance patch release when pending commits do not require a minor or major
bump. `comail-infra` deploys releases and rolls back by deploying an older
retained release.

## License and contributing

Licensed under GNU AGPL v3.0 only ([LICENSE](LICENSE)). See
[CONTRIBUTING.md](CONTRIBUTING.md), [AI_POLICY.md](AI_POLICY.md), and
[SECURITY.md](SECURITY.md).
