# IOT-1 Initial build: functional design

## Scope

The plan's version 10 covers two greenfield repositories, built in release order:

- **api** (`/workspace/iot-api`): a Fastify webhook API (`POST /api/webhook/tive`) that enqueues to BullMQ on Valkey 8.1. A separate worker transforms each job to PAXAFE sensor and location DTOs and persists them to PostgreSQL 18 with Drizzle. This repo also holds the health endpoints, the Bull Board dashboard, Docker Compose, migrations, tests and the README.
- **sender** (`/workspace/iot-sender`): a Node CLI that posts the sample Tive payloads to the API and prints a summary table.
- **console** (`/workspace/iot-console`) is not touched.

All three repositories are empty (only `.git`), so there's no existing example to match. The layout below follows standard Fastify plugin and route conventions and Drizzle's recommended `src/db/schema.ts` and `drizzle/` layout. There is no CLAUDE.md or AGENTS.md. The ticket's provided schema files (`tive-incoming-schema.json`, `px-sensor-schema.json`, `px-location-schema.json`, `sample-tive-payloads.json`) aren't in the workspace either (see A1).

## Change

### api: project and tooling

| File | What it holds |
|---|---|
| `package.json` / `package-lock.json` | ESM (`"type": "module"`), `engines.node: ">=26"`. All dependencies use exact versions with no `^` or `~`. This is required for `drizzle-orm`, `drizzle-kit` and `pg` (FR-5.1.10), and is applied to all of them for NIST SP 800-218 PW.4. Runtime dependencies: `fastify`, `@fastify/helmet`, `@fastify/rate-limit`, `@fastify/basic-auth`, `bullmq`, `ioredis`, `@bull-board/api`, `@bull-board/fastify`, `drizzle-orm`, `pg`, `ajv`, `ajv-formats`, `zod`, `pino`. Dev dependencies: `typescript`, `drizzle-kit`, `vitest`, `eslint`, `typescript-eslint`, `@types/pg`. Scripts: `build` (tsc → `dist/`), `dev`, `start` (`node dist/server.js`), `worker` (`node dist/worker.js`), `migrate` (`node dist/db/migrate.js`), `db:generate` (`drizzle-kit generate`), `test`, `test:unit`, `typecheck`, `lint`. |
| `tsconfig.json`, `eslint.config.js`, `vitest.config.ts` | Strict TS, `module`/`moduleResolution: nodenext`. Vitest has projects `unit` (no services) and `integration` (needs Valkey and the test DB; `globalSetup` runs migrations against `POSTGRES_TEST_DB`). |
| `schemas/*.json` | The three provided JSON Schemas, committed verbatim. |
| `tests/fixtures/sample-tive-payloads.json` | The provided samples, committed verbatim. |
| `drizzle.config.ts`, `drizzle/0000_init.sql`, `drizzle/meta/*` | Migrations generated at development time (`drizzle-kit generate --name init`) and committed (FR-5.4.7). |
| `Dockerfile` | Multi-stage on `node:26-slim`. The build stage runs `npm ci` and `npm run build`. The runtime stage installs production dependencies only (no `drizzle-kit`) and copies `dist/`, `schemas/` and `drizzle/`, including `meta/_journal.json` (FR-5.4.7). It runs as the `node` user. One image serves api, worker and migrate, each with a different `command`. |
| `docker-compose.yml` | Five services; see Configuration and NFR Infrastructure. **postgres**: `postgres:18`, with a `pg_isready -h 127.0.0.1 -U $POSTGRES_USER -d $POSTGRES_DB` healthcheck, a volume at `/var/lib/postgresql`, and `docker/postgres/init.sh` mounted into `/docker-entrypoint-initdb.d/`. **valkey**: `valkey/valkey:8.1` running `--appendonly yes --appendfsync everysec --maxmemory-policy noeviction --requirepass ${VALKEY_PASSWORD}`, with a `valkey-cli ping` healthcheck (auth via `REDISCLI_AUTH`) and a data volume. **migrate**: one-shot `npm run migrate`, waits for postgres to be healthy. **api**: waits for valkey to be healthy, on port 3000. **worker**: waits for migrate `service_completed_successfully` and for postgres and valkey to be healthy, with `WORKER_CONCURRENCY=5`. `QUEUE_UI_ENABLED=true` is set in compose. |
| `docker/postgres/init.sh` | Runs `CREATE DATABASE "${POSTGRES_TEST_DB}" OWNER "${POSTGRES_USER}"`. |
| `.env.example`, `.dockerignore` | Every variable under Configuration, with secrets left empty. `.env` is gitignored. |
| `README.md` | Setup (`cp .env.example .env`, `docker compose up`), migrations (`db:generate`, `migrate`), test commands, Bull Board access, the response contract, the AOF `everysec` trade-off (up to about 1 s of accepted jobs lost on a Valkey crash), the stack rationale (PostgreSQL 18, Drizzle, Valkey 8.1, Node 26 replace Lucid and MySQL), and the assumptions below. |

### api: source (`src/`)

| File | Responsibility |
|---|---|
| `config/env.ts` | A zod schema over `process.env`, parsed once at startup into a typed, frozen `Config`. On failure it lists the invalid variables by name (never their values) and exits non-zero (FR-5.4.1). If `QUEUE_UI_ENABLED=true`, it requires `QUEUE_UI_USER` and `QUEUE_UI_PASSWORD` (FR-5.4.2). `TRUST_PROXY` is parsed as boolean, hop count or a comma-separated CIDR list (FR-5.1.8). |
| `lib/crypto.ts` | `sha256(value): Buffer` and `digestEquals(a: Buffer, b: Buffer)` (wraps `crypto.timingSafeEqual`). Both sides are hashed first, so lengths are always equal (FR-5.1.5; ASVS V2.x and V6.2, SHA-256 per FIPS 180-4). |
| `lib/errors.ts` | `ServiceUnavailableError` (statusCode 503) and `errorHandler`, set on the root instance. It maps Fastify validation and content-type-parser errors to 400 `validation_failed`, passes through 4xx errors that carry a `statusCode`, returns 503 for `ServiceUnavailableError`, and returns 500 `internal_error` for anything else. Error bodies never include a stack or payload values (ASVS V7.4). 5xx errors are logged at `error` with the request ID. |
| `lib/valkey.ts` | `createValkeyClient(config, role)`. Roles: `rateLimit` and `queue` (API side) use `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, `connectTimeout: VALKEY_CONNECT_TIMEOUT_MS` and `commandTimeout: VALKEY_COMMAND_TIMEOUT_MS`, so they fail fast (FR-5.1.6). `worker` uses `maxRetriesPerRequest: null`, as BullMQ requires. |
| `lib/logger.ts` | Pino options: JSON output, `level: LOG_LEVEL`, redact `req.headers["x-api-key"]` and `req.headers.authorization` (FR-5.4.3). Fastify's `genReqId` is `crypto.randomUUID`, and the ID is echoed as the `x-request-id` response header. |
| `db/schema.ts` | Drizzle tables `paxafeSensors` and `paxafeLocations` (see Data model). |
| `db/client.ts` | `createDb(config)` returns `{ db, pool }`: a `pg.Pool` with `max: DATABASE_POOL_MAX`, wrapped in `drizzle-orm/node-postgres`. |
| `db/migrate.ts` | Runs `migrate(db, { migrationsFolder: 'drizzle' })` from `drizzle-orm/node-postgres/migrator`, ends the pool, and exits 0 or 1 (FR-5.4.7). |
| `validation/ajv.ts` | `createAjv()`: an Ajv instance with `coerceTypes: false`, `useDefaults: false`, `removeAdditional: false`, `allErrors: false` and `ajv-formats`. It picks `Ajv2020` when the schema's `$schema` declares 2020-12, otherwise draft-07. |
| `validation/tive.ts` | The webhook body schema: `allOf` of `schemas/tive-incoming-schema.json` and an overlay. The overlay requires `type: object` (rejects arrays, FR-5.2.1), `EntryTimeEpoch` as an integer with `minimum: 1e12` and `maximum: Number.MAX_SAFE_INTEGER` (milliseconds, exact under BIGINT `mode: 'number'`), and requires `Location.Latitude` between -90 and 90 and `Location.Longitude` between -180 and 180 (FR-5.2.2). It exports a compiled validator for the route's `validatorCompiler`. |
| `validation/paxafe.ts` | Compiled validators for `px-sensor-schema.json` and `px-location-schema.json` (FR-5.3.5). |
| `transform/types.ts` | A `TivePayload` interface mirroring the Tive schema paths used, plus `PaxafeSensor` and `PaxafeLocation` mirroring the PX schemas. |
| `transform/tive-to-paxafe.ts` | A pure function, `toPaxafe(payload): { sensor, location }`. It builds the nested DTOs per the PX schemas, uses `?? null` for every optional read (FR-5.3.3), and maps `DeviceName→device_id`, `DeviceId→device_imei`, `EntryTimeEpoch→timestamp` unchanged in ms (FR-5.3.4). It sets `provider: "Tive"` and `type: "Active"` (FR-5.3.6), the sensor fields per FR-5.3.7 and the location fields per FR-5.3.8, `full_address` from `FormattedAddress`, and `location_accuracy_category: null` (FR-5.3.10). `normalizeLocationSource(raw)` maps `.trim().toLowerCase()` `gps`/`wifi`/`cell` to `GPS`/`WiFi`/`Cellular`; anything else, including a non-string, becomes `null` (FR-5.3.9). Flattening the DTOs into columns is `toSensorRow`/`toLocationRow` in this same file. |
| `queue/tive-queue.ts` | `TIVE_QUEUE = 'tive-webhooks'` and job name `tive-reading`. `defaultJobOptions`: `attempts: JOB_ATTEMPTS`, `backoff: { type: 'exponential', delay: JOB_BACKOFF_MS }`, `removeOnComplete: { count: 1000, age: 86400 }`, `removeOnFail: { count: 5000, age: 604800 }` (FR-5.3.1, FR-5.3.2). `createQueue(connection)`. |
| `queue/enqueue.ts` | `jobIdFor(p)` returns `'tive-' + sha256hex(`${p.DeviceId}\|${p.EntryTimeEpoch}`)` (FR-5.2.3). `enqueueTivePayload(queue, payload)` calls `queue.getJob(id)`. If the job is **failed**, it calls `existing.retry('failed')`. If that throws because another request already moved the job (a BullMQ state-mismatch error), it's treated as accepted. If the job is **completed**, waiting, active or delayed, it does nothing. Otherwise it calls `queue.add(name, payload, { jobId })`, which is idempotent for a concurrent duplicate (FR-5.2.4). Any Valkey or BullMQ error is rethrown as `ServiceUnavailableError` (FR-5.2.6). It returns `job_id`. |
| `auth/api-key.ts` | Two hooks. `markApiKey` (step 1): if `x-api-key` is a single string, it sets `request.apiKeyDigest = sha256(header)` and `request.authenticated = digestEquals(digest, config.apiKeyDigest)`. A missing, non-string or array header sets `authenticated = false` and leaves no digest (FR-5.1.3, FR-5.1.4). `requireApiKey` (step 3): if not authenticated, replies 401 `{ error: 'unauthorized' }`. The expected digest is computed once at startup. Decorators are declared via `declare module 'fastify'`. |
| `plugins/rate-limit.ts` | Registers `@fastify/rate-limit` with `global: false`, `redis: rateLimit client`, `nameSpace: 'iot-api-rl:'`, `max: RATE_LIMIT_MAX`, `timeWindow: RATE_LIMIT_WINDOW_MS`, `skipOnError: false`, and headers including `retry-after` on 429 (FR-5.1.6, FR-5.1.7). It exports `webhookRateLimitHook(fastify)`, which wraps `fastify.rateLimit({ keyGenerator })`. The key is `` `key:${apiKeyDigest hex}` `` only when the request is **authenticated**, otherwise `` `ip:${request.ip}` ``. A wrong key therefore lands in the IP bucket and can't spread brute force across digests (OWASP API4:2023, ASVS V2.2.1). The wrapper rethrows errors carrying a 4xx `statusCode` (the 429) and converts anything else (store failure) into `ServiceUnavailableError`, giving 503 (FR-5.1.7). The 429 body is `{ error: 'rate_limited', retry_after_seconds }`. |
| `plugins/queue-ui.ts` | Registered only when `QUEUE_UI_ENABLED`. An encapsulated child plugin registers `@fastify/basic-auth`. Its `validate` compares SHA-256 digests of the user and password against the configured ones with `digestEquals` (both are checked, no short-circuit), uses `authenticate: { realm: 'iot-api-queues' }`, and adds `onRequest: fastify.basicAuth` (FR-5.4.2). It mounts the Bull Board `FastifyAdapter` with `setBasePath('/admin/queues')` over the API's queue. An `onSend` hook in this scope replaces helmet's CSP with the policy Bull Board needs (`default-src 'self'`; `script-src 'self'`; `style-src 'self' 'unsafe-inline'` plus Bull Board's font origins; `img-src 'self' data:`). The builder narrows it to what the pinned Bull Board version loads (FR-5.1.2). |
| `routes/webhook.ts` | `POST /api/webhook/tive` with `onRequest: [markApiKey, webhookRateLimitHook, requireApiKey]` in that order. All three run before body parsing, so an unauthenticated malformed body gets 401, not 400. It also sets `schema.body` to the Tive schema, `validatorCompiler` from `validation/tive.ts`, and response schema 202 `{ status: 'accepted', job_id }`. The handler calls `enqueueTivePayload` and replies 202 (FR-5.1.1, FR-5.2.5). Being route-scoped is what exempts every other route from auth and rate limiting (FR-5.1.9). |
| `routes/health.ts` | `GET /health` → 200 `{ status: 'ok' }` (FR-5.4.4). `GET /ready` → `queue client.ping()` succeeds → 200 `{ status: 'ready' }`, otherwise 503 `{ status: 'unavailable', checks: { valkey: 'down' } }`. PostgreSQL is not checked (FR-5.4.5). |
| `app.ts` | `buildApp(config, deps?)` returns an unstarted Fastify instance, so tests can inject clients. It uses `bodyLimit: 1048576` (FR-5.1.2), `trustProxy`, and the logger options. It registers `@fastify/helmet` globally (FR-5.1.2), the error handler, rate-limit, queue-ui, health and webhook routes. `onClose` hooks close the queue and both Valkey clients. |
| `server.ts` | Loads config, builds and listens on `HOST:PORT`. On SIGTERM and SIGINT it calls `app.close()`, which drains connections and runs the `onClose` hooks. A 10 s guard forces exit 1 (FR-5.4.6). |
| `worker/persist.ts` | `persistReading(db, rows, overrides?)` runs in a single `db.transaction` (FR-5.3.12). It inserts the sensor with `.onConflictDoNothing({ target: [deviceImei, timestamp] }).returning({ id, uuid })`. With zero rows it returns `{ status: 'duplicate' }`. Otherwise it inserts the location with `sensor_id = id` and returns `{ status: 'stored', sensor_uuid, location_uuid }` (FR-5.3.11, FR-5.3.13). `overrides` (`sensorUuid`, `locationUuid`) is a function parameter used only by tests. It is never read from job data, so a webhook caller can't choose UUIDs. |
| `worker/processor.ts` | `createProcessor({ db, logger })` returns `async (job) => …`. It calls `toPaxafe(job.data)`, validates both DTOs, and throws `UnrecoverableError('paxafe_validation_failed')` on failure (FR-5.3.14). It then flattens and calls `persistReading` inside `try/catch`. In the catch, `const pgErr = err.cause ?? err`. If `pgErr.code === '23505'`: constraint `uq_paxafe_sensors_imei_ts` or `uq_paxafe_locations_imei_ts` logs at `info` and returns `{ status: 'duplicate' }`. Constraint `uq_paxafe_sensors_uuid`, `uq_paxafe_locations_uuid` or `uq_paxafe_locations_sensor_id` throws `UnrecoverableError`. Anything else is rethrown so BullMQ retries it (FR-5.3.13). Logs carry `job_id`, `device_imei` and `timestamp`, never the full payload. |
| `worker.ts` | Loads config and creates the db and worker Valkey client. At startup it checks `SELECT 1` and `PING`, exiting 1 if either fails (FR-5.4.5). It starts `new Worker(TIVE_QUEUE, processor, { connection, concurrency: WORKER_CONCURRENCY })` and logs `failed` and `error` events. On SIGTERM and SIGINT it runs `worker.close()`, then `pool.end()`, then `connection.quit()`, with a 10 s guard (FR-5.4.6). |

### sender (`/workspace/iot-sender`)

| File | What it holds |
|---|---|
| `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.js` | ESM, Node 26, exact-pinned dependencies (`zod`, plus dev dependencies `typescript`, `vitest`, `eslint`). Scripts: `build`, `send` (`node dist/cli.js`), `test`, `typecheck`, `lint`. `fetch`, `AbortSignal.timeout` and `util.parseArgs` are built in, so there are no HTTP or CLI dependencies. |
| `data/sample-tive-payloads.json` | The provided samples, committed verbatim. |
| `src/config.ts` | zod-validated `API_URL`, `TIVE_API_KEY` and `REQUEST_TIMEOUT_MS`. Fails with variable names only. |
| `src/payloads.ts` | `loadPayloads(path)` reads the file and returns the inner payload objects (FR-5.5.1; see A9). Unreadable or unparseable files exit 1 with a message. |
| `src/send.ts` | `sendPayload(payload, config)` POSTs JSON to `${API_URL}/api/webhook/tive` with `x-api-key` and `signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)` (FR-5.5.2). It returns `{ ok: status === 202, status, jobId?, error?, durationMs }` (FR-5.5.3). It never throws: timeouts become `timeout after N ms`, network errors become their message, and non-202 responses carry the body's `error` field (FR-5.5.4). |
| `src/summary.ts` | `renderSummary(results)` returns the table text shown under UI states. |
| `src/cli.ts` | Parses `--file <path>`, defaulting to `data/sample-tive-payloads.json`. Sends payloads sequentially, prints one progress line per payload, then the summary. Exits 0 if every result is ok, otherwise 1. The API key is never printed. |
| `.env.example`, `README.md` | Configuration, how to run against the compose stack, and what the summary shows. |

## Data model and migrations

One migration, `drizzle/0000_init.sql`, creates both tables. It is additive and has nothing to drop.

**`paxafe_sensors`**: `id bigserial PK` (`mode: 'number'`), `uuid uuid NOT NULL DEFAULT uuidv7()` (``sql`uuidv7()` ``, not `.defaultRandom()`), `device_id text`, `device_imei text NOT NULL`, `timestamp bigint NOT NULL` (`mode: 'number'`), `provider text NOT NULL`, `type text NOT NULL`, `temperature`, `humidity`, `light_level`, `accelerometer_x/_y/_z`, `accelerometer_magnitude` (all `double precision NULL`).

**`paxafe_locations`**: `id bigserial PK`, `uuid uuid NOT NULL DEFAULT uuidv7()`, `sensor_id bigint NOT NULL` with FK `fk_paxafe_locations_sensor_id` → `paxafe_sensors(id)`, `device_id text`, `device_imei text NOT NULL`, `timestamp bigint NOT NULL`, `provider text NOT NULL`, `type text NOT NULL`, `latitude double precision NOT NULL`, `longitude double precision NOT NULL`, `location_accuracy double precision NULL`, `location_accuracy_category text NULL`, `location_source text NULL`, `full_address text NULL`, `battery_level double precision NULL`, `cellular_dbm double precision NULL`, `wifi_access_points integer NULL`.

**Constraints and indexes** (names are load-bearing for the worker's classification): `uq_paxafe_sensors_uuid`, `uq_paxafe_locations_uuid`, `uq_paxafe_sensors_imei_ts (device_imei, timestamp)`, `uq_paxafe_locations_imei_ts (device_imei, timestamp)` and `uq_paxafe_locations_sensor_id (sensor_id)`, all unique. Non-unique `ix_paxafe_sensors_device_ts` and `ix_paxafe_locations_device_ts` on `(device_id, timestamp)`.

**Time:** `timestamp` is the device's epoch milliseconds, stored as given. Epoch time is UTC by definition and is converted only for display. No other date or time columns are added.

## API contract

`POST /api/webhook/tive`: header `x-api-key`, `Content-Type: application/json`, body is one Tive object of 1 MB or less.

| Status | Body | When |
|---|---|---|
| 202 | `{ "status": "accepted", "job_id": "tive-<64 hex>" }` | Enqueued, already queued, retried from failed, or already completed (no-op) |
| 400 | `{ "error": "validation_failed", "message": "<ajv path + message>" }` | Schema failure, array body, malformed or empty JSON, ms or lat/long bounds |
| 401 | `{ "error": "unauthorized" }` | Key missing, invalid or array-valued (checked before the body) |
| 413 | `{ "error": "payload_too_large" }` | Body over 1 MB |
| 415 | `{ "error": "unsupported_media_type" }` | Content type isn't JSON |
| 429 | `{ "error": "rate_limited", "retry_after_seconds": n }` + `Retry-After` | Bucket exceeded |
| 503 | `{ "error": "service_unavailable" }` | Valkey down (rate limit store or enqueue) |
| 500 | `{ "error": "internal_error" }` | Programming error |

`GET /health` returns 200. `GET /ready` returns 200 or 503 as described above. `GET /admin/queues` is the Bull Board UI behind HTTP Basic auth, served only when enabled.

## Permissions

- The webhook route requires the single shared API key. Comparison is digest-based and constant-time, and the rate limit buckets unauthenticated and wrong-key requests by IP (ASVS V2.2.1 and V4.1; OWASP API2 and API4:2023).
- `/admin/queues` requires Basic auth with `QUEUE_UI_USER`/`QUEUE_UI_PASSWORD` and is off unless `QUEUE_UI_ENABLED=true`. Bull Board can retry and remove jobs, so it's treated as an admin surface.
- `/health` and `/ready` are public and expose no internals beyond up or down.

## UI states

The only screen this change designs is the sender's terminal summary. Bull Board is used unmodified, and its login is the browser's native Basic auth prompt.

```html wireframe
<div class="font-mono text-sm bg-gray-100 text-gray-700 p-4 border border-gray-400 w-full">
  <div>Sending 3 payloads to http://localhost:3000/api/webhook/tive</div>
  <div>[1/3] 202 tive-3f9a…c21e (84 ms)</div>
  <div>[2/3] 202 tive-77b0…9d04 (61 ms)</div>
  <div>[3/3] FAILED timeout after 5000 ms</div>
  <table class="mt-3 w-full border border-gray-400">
    <thead class="bg-gray-200">
      <tr><th class="px-2 text-left">#</th><th class="px-2 text-left">Device</th><th class="px-2 text-left">EntryTimeEpoch</th><th class="px-2 text-left">Status</th><th class="px-2 text-left">Result</th><th class="px-2 text-left">Duration (ms)</th></tr>
    </thead>
    <tbody>
      <tr><td class="px-2">1</td><td class="px-2">863257063350583</td><td class="px-2">1739215646000</td><td class="px-2">202</td><td class="px-2">tive-3f9a…c21e</td><td class="px-2">84</td></tr>
      <tr><td class="px-2">2</td><td class="px-2">863257063350583</td><td class="px-2">1739215946000</td><td class="px-2">202</td><td class="px-2">tive-77b0…9d04</td><td class="px-2">61</td></tr>
      <tr><td class="px-2">3</td><td class="px-2">863257063350591</td><td class="px-2">1739216246000</td><td class="px-2">—</td><td class="px-2">timeout after 5000 ms</td><td class="px-2">5001</td></tr>
    </tbody>
  </table>
  <div class="mt-3">Succeeded: 2   Failed: 1</div>
</div>
```

For a non-202 response, the Status column shows the HTTP code and Result shows the body's `error` (for example `401` / `unauthorized`). The full `job_id` is printed. It's shortened here only to fit.

## Configuration

All variables are new, read only through `config/env.ts` (api) or `src/config.ts` (sender), and listed in each repo's `.env.example`.

**api**
- `NODE_ENV`: setting, runtime mode (sandbox: `development`)
- `HOST`: setting, listen address (sandbox: `0.0.0.0`)
- `PORT`: setting, listen port (sandbox: `3000`)
- `LOG_LEVEL`: setting, Pino level (sandbox: `info`)
- `TRUST_PROXY`: setting, Fastify `trustProxy` value (sandbox: `false`)
- `TIVE_API_KEY`: secret, the shared key Tive sends in `x-api-key`
- `POSTGRES_HOST`: setting, database host (sandbox: `postgres`)
- `POSTGRES_PORT`: setting, database port (sandbox: `5432`)
- `POSTGRES_USER`: setting, database role (sandbox: `iot`)
- `POSTGRES_PASSWORD`: secret, database role password, also used by the postgres container
- `POSTGRES_DB`: setting, application database (sandbox: `iot`)
- `POSTGRES_TEST_DB`: setting, test database created by `init.sh` (sandbox: `iot_test`)
- `DATABASE_POOL_MAX`: setting, `pg` pool size (sandbox: `10`)
- `VALKEY_URL`: setting, Valkey address without credentials (sandbox: `redis://valkey:6379`)
- `VALKEY_PASSWORD`: secret, Valkey `requirepass`, used by the container and every client
- `VALKEY_CONNECT_TIMEOUT_MS`: setting, fail-fast connect timeout (sandbox: `2000`)
- `VALKEY_COMMAND_TIMEOUT_MS`: setting, fail-fast command timeout for the API clients (sandbox: `1000`)
- `RATE_LIMIT_MAX`: setting, requests per window per bucket (sandbox: `100`)
- `RATE_LIMIT_WINDOW_MS`: setting, rate limit window (sandbox: `60000`)
- `JOB_ATTEMPTS`: setting, BullMQ attempts per job (sandbox: `5`)
- `JOB_BACKOFF_MS`: setting, initial exponential backoff (sandbox: `1000`)
- `WORKER_CONCURRENCY`: setting, worker concurrency (sandbox: `5`)
- `QUEUE_UI_ENABLED`: setting, mounts Bull Board, defaults to `false` (sandbox: `true`)
- `QUEUE_UI_USER`: setting, Bull Board username (sandbox: `admin`)
- `QUEUE_UI_PASSWORD`: secret, Bull Board password

**sender**
- `API_URL`: setting, Integration API base URL (sandbox: `http://localhost:3000`)
- `TIVE_API_KEY`: secret, same value as the API's key
- `REQUEST_TIMEOUT_MS`: setting, per-request timeout (sandbox: `5000`)

## Release order and compatibility

1. **api**: ships first and stands alone. Compose runs the `migrate` service, which creates both tables (initial and additive), before the worker starts. The API itself needs only Valkey.
2. **console**: no change.
3. **sender**: ships after the api, since it only calls the existing `POST /api/webhook/tive` contract. Released before the api, it would just report connection failures and wouldn't break anything.

The release is revertible because there's no prior schema or data. No browser frontend is involved, so there are no open tabs during deploy. During an API restart, Tive or the sender may see connection errors or 503s and retry. No accepted write is lost beyond the documented AOF window.

## Test plan

Vitest in both repos. The **unit** project needs no services. **Integration** uses compose Valkey and `POSTGRES_TEST_DB`.

**api unit**
- `toPaxafe`: each sample in the fixtures maps to the expected sensor and location DTOs, and both pass the PX validators. Missing optional fields (Temperature, Humidity, Light, Accelerometer, Battery, Cellular, Accuracy, Wifi count, FormattedAddress) become `null`. `0` and `0.0` are preserved. `provider` and `type` are constant. `location_accuracy_category` is always `null`. `timestamp` is unchanged in ms.
- `normalizeLocationSource`: covers `" GPS "`, `"wifi"`, `"Cell"`, an unknown value, missing and non-string input.
- `jobIdFor`: deterministic, `tive-` + 64 hex characters, and different for a different IMEI or timestamp.
- `digestEquals` and `markApiKey`: correct key, wrong key, wrong length, missing header, array header.
- Env config: a missing required variable fails, and `QUEUE_UI_ENABLED=true` without credentials fails.

**api integration** (`buildApp` + `inject`)
- 401 for missing, wrong and array keys. A malformed body with no key gets 401, not 400.
- 400 for schema violation, array body, malformed JSON, empty body, `EntryTimeEpoch` < 1e12, a string where a number is expected (no coercion), and missing or out-of-range lat/long.
- 202 with `job_id`, and the job exists in the queue.
- 429 with `Retry-After` after `RATE_LIMIT_MAX`. An unauthenticated flood gets 429 before 401.
- 503 on the webhook and on `/ready` when the app is built with Valkey clients pointing at an unused port.
- `/health` returns 200 and `/ready` returns 200.
- `/admin/queues` returns 401 without credentials and 200 with them.
- `enqueueTivePayload`: a redelivery of a failed job moves it back to waiting, including two concurrent redeliveries. A redelivery of a completed job is a no-op that returns the same `job_id`.

**api worker** (against the test DB, tables truncated per test)
- Processing a job stores one sensor and one location linked by `sensor_id`, with distinct PostgreSQL-generated UUIDv7s (version nibble `7`).
- The same `(device_imei, timestamp)` processed again returns `{ status: 'duplicate' }` and leaves one row each.
- Forced `uuid` collisions (via `persistReading` overrides) and a forced `sensor_id` collision throw `UnrecoverableError`. This covers both a raw `pg` error and a `DrizzleQueryError` with `cause`.
- Any other DB error is rethrown as a plain error, so BullMQ retries it.
- A DTO that fails PX validation throws `UnrecoverableError`.

**sender**
- `loadPayloads` extracts the inner objects from the sample file.
- `sendPayload`, against a local `node:http` test server: 202 is ok; 401, 400 and 503 are failures carrying `error`; a server that never responds hits the timeout; a refused connection is a failure. None of these throw.
- `renderSummary`: rows and totals.
- CLI: exit code 1 when any result fails.

## Assumptions

- **A1.** The four provided schema and sample files are committed verbatim (`iot-api/schemas/`, `iot-api/tests/fixtures/`, `iot-sender/data/`). They aren't in the workspace yet, so DTO nesting and the Tive field paths are built from those files, and the plan's paths (FR-5.3.4, FR-5.3.7, FR-5.3.8) are taken as matching them.
- **A2.** Plan-mandated extra checks (ms epoch, lat/long bounds, object only) are layered on as an `allOf` overlay rather than by editing the provided Tive schema. This keeps the provided file verbatim.
- **A3.** `EntryTimeEpoch` also gets `maximum: Number.MAX_SAFE_INTEGER`, so BIGINT `mode: 'number'` round-trips exactly.
- **A4.** First write wins for a `(device_imei, timestamp)` pair. A later payload with the same pair but different content is acknowledged with 202 and dropped as a duplicate, consistent with FR-5.2.4 and FR-5.3.13.
- **A5.** A job that's already waiting, active or delayed is treated like a completed job: 202 and no re-add. This is BullMQ's native `jobId` dedupe, which the plan doesn't address.
- **A6.** A PAXAFE DTO that fails its schema is a non-retryable mapping fault (`UnrecoverableError`), visible in Bull Board's failed list for 7 days.
- **A7.** The rate-limit bucket uses the key digest only when the key is valid. A wrong key is bucketed by IP. This is how FR-5.1.3's "authenticated requests" is read.
- **A8.** Valkey runs with `requirepass` (`VALKEY_PASSWORD`) in compose. Credentials stay out of `VALKEY_URL`.
- **A9.** The sample file wraps each payload in an outer record. `loadPayloads` returns each record's payload object, or the record itself when the file is a plain array of payloads.
- **A10.** The sender sends sequentially, because it's a verification tool, not a load generator. The exit code is non-zero on any failure, so it can gate scripts.
- **A11.** Numeric readings are `double precision` and the WiFi AP count is `integer`. Text fields are `text`, so nothing is truncated.
- **A12.** The data is shipment telemetry, with no personal, health or card data, so NIST SP 800-122, HIPAA and PCI DSS don't apply.
- **A13.** Exact dependency versions are chosen by the builder at build time (current releases supporting Node 26) and locked in `package-lock.json`. The design doesn't fix version numbers.
- **A14.** Default Fastify request logs (status, request ID, IP) are the record of 401 and 429 outcomes. No extra security logging is added.

## Open questions

None.

## Open risks

- **The provided schemas differ from the plan's field paths** (A1). Mitigation: unit tests run every provided sample through `toPaxafe` and the PX validators, so any mismatch fails CI rather than surfacing at runtime.
- **Rate-limit plugin internals.** The 503 mapping relies on store errors propagating from the `fastify.rateLimit()` hook with `skipOnError: false`. Mitigation: the "503 on Valkey down" integration test pins this behavior against the locked plugin version.
- **Bull Board CSP.** A policy that's too strict blanks the dashboard; one that's too loose weakens it. Mitigation: the CSP override is scoped to `/admin/queues` only, and the builder verifies it by loading the dashboard. The UI is disabled by default outside local development.
- **Valkey AOF `everysec`** can lose up to about 1 s of already-acknowledged jobs on a Valkey crash. Mitigation: this is documented in the README, and Tive redeliveries are deduplicated safely.
- **Completed-job retention (24 h / 1000)** means a late redelivery re-enqueues. Mitigation: the worker's `ON CONFLICT … DO NOTHING` makes it a `duplicate` no-op.
- **Single static API key.** Rotating it requires a restart and a coordinated change on Tive's side. Mitigation: documented in the README. It's within the plan's single-key scope.
