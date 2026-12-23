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
| `package.json` / `package-lock.json` | ESM (`"type": "module"`), `engines.node: ">=26"`. All dependencies use exact versions with no `^` or `~`. This is required for `drizzle-orm`, `drizzle-kit` and `pg` (FR-5.1.10), and is applied to all of them for NIST SP 800-218 PW.4. Runtime dependencies: `fastify`, `@fastify/helmet`, `@fastify/rate-limit`, `@fastify/basic-auth`, `bullmq`, `ioredis`, `@bull-board/api`, `@bull-board/fastify`, `drizzle-orm`, `pg`, `ajv`, `ajv-formats`, `zod`, `pino`. Dev dependencies: `typescript`, `drizzle-kit`, `vitest`, `eslint`, `typescript-eslint`, `@types/pg`. Scripts: `build` (tsc → `dist/`), `dev` (`node --watch --env-file-if-exists=.env dist/server.js`, run beside `npm run build -- --watch`), `start` (`node --env-file-if-exists=.env dist/server.js`), `worker` (`node --env-file-if-exists=.env dist/worker.js`), `migrate` (`node --env-file-if-exists=.env dist/db/migrate.js`), `db:generate` (`drizzle-kit generate`), `test`, `test:unit`, `test:integration`, `typecheck`, `lint`. `--env-file-if-exists` loads `.env` for native runs and never overrides variables already in the environment, so Compose-supplied values and CI variables win; the image has no `.env`, so the flag is a no-op there. |
| `tsconfig.json`, `eslint.config.js`, `vitest.config.ts` | Strict TS, `module`/`moduleResolution: nodenext`. `vitest.config.ts` calls `process.loadEnvFile('.env')` when the file exists (it also leaves already-set variables alone), so test workers inherit it. Vitest has projects `unit` (no services) and `integration` (needs Valkey and the test DB, reached on the host ports compose publishes; `globalSetup` runs migrations against `POSTGRES_TEST_DB` using `loadMigrateConfig` with `POSTGRES_DB` overridden). |
| `schemas/*.json` | The three provided JSON Schemas, committed verbatim. |
| `tests/fixtures/sample-tive-payloads.json` | The provided samples, committed verbatim. |
| `drizzle.config.ts`, `drizzle/0000_init.sql`, `drizzle/meta/*` | Migrations generated at development time (`drizzle-kit generate --name init`) and committed (FR-5.4.7). |
| `Dockerfile` | Multi-stage on `node:26-slim`. The build stage runs `npm ci` and `npm run build`. The runtime stage installs production dependencies only (no `drizzle-kit`) and copies `dist/`, `schemas/` and `drizzle/`, including `meta/_journal.json` (FR-5.4.7). It runs as the `node` user. One image serves api, worker and migrate, each with a different `command`. |
| `docker-compose.yml` | Five services; see Configuration and NFR Infrastructure. **postgres**: `postgres:18`, with a `pg_isready -h 127.0.0.1 -U $POSTGRES_USER -d $POSTGRES_DB` healthcheck, a volume at `/var/lib/postgresql`, port `127.0.0.1:5432:5432` published for native tests and tooling, and `docker/postgres/init.sh` mounted into `/docker-entrypoint-initdb.d/`. **valkey**: `valkey/valkey:8.1` running `--appendonly yes --appendfsync everysec --maxmemory-policy noeviction --requirepass ${VALKEY_PASSWORD}`, with a `valkey-cli ping` healthcheck (auth via `REDISCLI_AUTH`), a data volume and port `127.0.0.1:6379:6379` published. **migrate**: one-shot `npm run migrate`, waits for postgres to be healthy. **api**: waits for valkey to be healthy, on port 3000. **worker**: waits for migrate `service_completed_successfully` and for postgres and valkey to be healthy, with `WORKER_CONCURRENCY=5`. `QUEUE_UI_ENABLED=true` is set in compose. All three of `api`, `worker` and `migrate` load `env_file: .env` and then set `environment: { POSTGRES_HOST: postgres, VALKEY_URL: redis://valkey:6379 }`. `environment` takes precedence over `env_file`, so one `.env` with `localhost` addresses serves both Compose and native dev and tests. |
| `docker/postgres/init.sh` | Runs `CREATE DATABASE "${POSTGRES_TEST_DB}" OWNER "${POSTGRES_USER}"`. |
| `.env.example`, `.dockerignore` | Every variable under Configuration, with secrets left empty. `.env` is gitignored. |
| `README.md` | Setup (`cp .env.example .env`, `docker compose up`; native runs read `.env` via `--env-file-if-exists`), migrations (`db:generate`, `migrate`), test commands (`docker compose up -d postgres valkey`, then `npm run test:integration` on the published host ports; `init.sh` creates the test database only on first volume initialization), Bull Board access, the response contract, the AOF `everysec` trade-off (up to about 1 s of accepted jobs lost on a Valkey crash), the stack rationale (PostgreSQL 18, Drizzle, Valkey 8.1, Node 26 replace Lucid and MySQL), and the assumptions below. |

### api: source (`src/`)

| File | Responsibility |
|---|---|
| `config/env.ts` | One zod base schema (`NODE_ENV`, `LOG_LEVEL`, `VALKEY_URL`, `VALKEY_PASSWORD`, `VALKEY_CONNECT_TIMEOUT_MS`) shared by three per-process loaders that each parse `process.env` once into a typed, frozen config (FR-5.4.1). `loadApiConfig()` adds `HOST`, `PORT`, `TRUST_PROXY`, `TIVE_API_KEY`, `VALKEY_COMMAND_TIMEOUT_MS`, the rate-limit settings, `JOB_ATTEMPTS`, `JOB_BACKOFF_MS` and `QUEUE_UI_*`; it has no `POSTGRES_*` or worker variables, as the API needs only Valkey. `loadWorkerConfig()` adds `POSTGRES_*`, `DATABASE_POOL_MAX` and `WORKER_CONCURRENCY`; it needs no `TIVE_API_KEY` or `QUEUE_UI_*`. `loadMigrateConfig()` requires only `POSTGRES_*` (no Valkey). `server.ts`, `worker.ts` and `db/migrate.ts` each call only their own loader. On failure a loader lists the invalid variables by name (never their values) and exits non-zero. If `QUEUE_UI_ENABLED=true`, the API loader requires `QUEUE_UI_USER` and `QUEUE_UI_PASSWORD` (FR-5.4.2). `TRUST_PROXY` is parsed explicitly (FR-5.1.8): unset or `'false'` → `false`, `'true'` → `true`, `^\d+$` → number, anything else → a comma-split, trimmed `string[]`. It is never passed on as a raw string, so `'false'` can't become truthy. |
| `lib/crypto.ts` | `sha256(value): Buffer` and `digestEquals(a: Buffer, b: Buffer)` (wraps `crypto.timingSafeEqual`). Both sides are hashed first, so lengths are always equal (FR-5.1.5; ASVS V2.x and V6.2, SHA-256 per FIPS 180-4). |
| `lib/errors.ts` | `ServiceUnavailableError` (statusCode 503), `isValkeyUnavailable(err)` and `errorHandler`, set on the root instance. `isValkeyUnavailable` is the one narrow classifier for both the rate-limit wrapper and enqueue. It is true only for ioredis connection, timeout and offline-queue errors (`MaxRetriesPerRequestError`, "Connection is closed", "Command timed out", "Stream isn't writeable and enableOfflineQueue options is false"), Node socket error codes (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`) and Redis `ReplyError`s (for example `OOM`, which `noeviction` raises when Valkey is full, and `LOADING`). The exact class and message list is confirmed against the pinned ioredis version and fixed by tests; any other error, such as a `TypeError`, is not matched. `errorHandler` applies this precedence: (1) `ServiceUnavailableError` → 503 `service_unavailable`; (2) Fastify schema-validation errors and `FST_ERR_CTP_INVALID_JSON_BODY` / `FST_ERR_CTP_EMPTY_JSON_BODY` → 400 `validation_failed`; (3) `FST_ERR_CTP_BODY_TOO_LARGE` → 413 `payload_too_large`, `FST_ERR_CTP_INVALID_MEDIA_TYPE` → 415 `unsupported_media_type`; (4) any other error with a 4xx `statusCode` (notably the 429, with the `Retry-After` and `x-ratelimit-*` headers already set on the reply) is sent with that status and its own body; (5) anything else → 500 `internal_error`. Error bodies never include a stack or payload values (ASVS V7.4). 5xx errors are logged at `error` with the request ID. |
| `lib/valkey.ts` | `createValkeyClient(config, role)`. Roles `rateLimit` and `queue` (API side) use `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, `connectTimeout: VALKEY_CONNECT_TIMEOUT_MS` and `commandTimeout: VALKEY_COMMAND_TIMEOUT_MS`, so they fail fast (FR-5.1.6). The API's BullMQ `Queue` connection and the `/ready` readiness client are separate instances of the `queue` role. `worker` uses `maxRetriesPerRequest: null`, as BullMQ requires, and only the worker process uses it. |
| `lib/logger.ts` | Pino options: JSON output, `level: LOG_LEVEL`, redact `req.headers["x-api-key"]` and `req.headers.authorization` with censor `[REDACTED]` (FR-5.4.3). Fastify's `genReqId` is `crypto.randomUUID`, and the ID is echoed as the `x-request-id` response header. |
| `db/schema.ts` | Drizzle tables `paxafeSensors` and `paxafeLocations` (see Data model). |
| `db/client.ts` | `createDb(dbConfig)` takes the `POSTGRES_*` and `DATABASE_POOL_MAX` fields and returns `{ db, pool }`: a `pg.Pool` with `max: DATABASE_POOL_MAX`, wrapped in `drizzle-orm/node-postgres`. |
| `db/migrate.ts` | Runs `migrate(db, { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) })` from `drizzle-orm/node-postgres/migrator`, so the folder resolves from the file (`dist/db/` → repo or image root), not the working directory. It ends the pool and exits 0 or 1 (FR-5.4.7). |
| `validation/ajv.ts` | `createAjv(vendorSchema)`: an Ajv instance with `coerceTypes: false`, `useDefaults: false`, `removeAdditional: false`, `allErrors: false` and `ajv-formats`. It picks `Ajv2020` when the vendor schema's `$schema` declares 2020-12, otherwise draft-07, before anything is composed. |
| `validation/tive.ts` | Loads `schemas/tive-incoming-schema.json` unchanged and registers it with `ajv.addSchema(tiveSchema, 'tive-incoming')`, so its own `$schema`, `$id` and root-relative `$ref` pointers resolve against their own root. It then compiles `{ allOf: [{ $ref: 'tive-incoming' }, overlay] }`; the vendor document is never nested inline. The overlay requires `type: object` (rejects arrays, FR-5.2.1), `required: ['DeviceId', 'DeviceName', 'EntryTimeEpoch', 'Location']`, `EntryTimeEpoch` as an integer with `minimum: 1000000000000` and `maximum: Number.MAX_SAFE_INTEGER` (milliseconds, exact under BIGINT `mode: 'number'`), and `Location` as an object requiring `Latitude` (number, -90 to 90) and `Longitude` (number, -180 to 180) (FR-5.2.2). It exports a compiled validator for the route's `validatorCompiler`. A unit test compiles it against the committed schema and checks that a valid sample passes and each overlay rule rejects. |
| `validation/paxafe.ts` | Compiled validators for `px-sensor-schema.json` and `px-location-schema.json` (FR-5.3.5). |
| `transform/types.ts` | A `TivePayload` interface mirroring the Tive schema paths used, plus `PaxafeSensor` and `PaxafeLocation` mirroring the PX schemas. |
| `transform/tive-to-paxafe.ts` | A pure function, `toPaxafe(payload): { sensor, location }`. It builds the nested DTOs per the PX schemas, uses `?? null` for every optional read (FR-5.3.3), and maps `DeviceName→device_id`, `DeviceId→device_imei`, `EntryTimeEpoch→timestamp` unchanged in ms (FR-5.3.4). It sets `provider: "Tive"` and `type: "Active"` (FR-5.3.6), the sensor fields per FR-5.3.7 and the location fields per FR-5.3.8, `full_address` from `FormattedAddress`, and `location_accuracy_category: null` (FR-5.3.10). `location_accuracy` and `battery_level` are integers in the PX schema, so they are rounded with `Math.round` when present (a no-op for integer input) and stay `null` when missing (A11). `normalizeLocationSource(raw)` maps `.trim().toLowerCase()` `gps`/`wifi`/`cell` to `GPS`/`WiFi`/`Cellular`; anything else, including a non-string, becomes `null` (FR-5.3.9). Flattening the DTOs into columns is `toSensorRow`/`toLocationRow` in this same file. |
| `queue/tive-queue.ts` | `TIVE_QUEUE = 'tive-webhooks'` and job name `tive-reading`. `defaultJobOptions`: `attempts: JOB_ATTEMPTS`, `backoff: { type: 'exponential', delay: JOB_BACKOFF_MS }`, `removeOnComplete: { count: 1000, age: 86400 }`, `removeOnFail: { count: 5000, age: 604800 }` (FR-5.3.1, FR-5.3.2). `createQueue(connection)`. |
| `queue/enqueue.ts` | `jobIdFor(p)` returns `'tive-' + sha256hex(`${p.DeviceId}\|${p.EntryTimeEpoch}`)` (FR-5.2.3). `enqueueTivePayload(queue, payload)` calls `queue.getJob(id)`. If the job is **failed**, it calls `existing.retry('failed')`. If that throws because another request already moved the job (a BullMQ state-mismatch error), it's treated as accepted. If the job is **completed**, waiting, active or delayed, it does nothing. Otherwise it calls `queue.add(name, payload, { jobId })`, which is idempotent for a concurrent duplicate (FR-5.2.4). An error for which `isValkeyUnavailable(err)` is true (connection, timeout, offline queue, socket, `ReplyError` such as `OOM`) is rethrown as `ServiceUnavailableError`; any other error is rethrown unchanged and becomes a 500 (FR-5.2.6). It returns `job_id`. |
| `auth/api-key.ts` | Two hooks. `markApiKey` (step 1): if `x-api-key` is a single string, it sets `request.apiKeyDigest = sha256(header)` and `request.authenticated = digestEquals(digest, config.apiKeyDigest)`. A missing, non-string or array header sets `authenticated = false` and leaves no digest (FR-5.1.3, FR-5.1.4). `requireApiKey` (step 3): if not authenticated, replies 401 `{ error: 'unauthorized' }`. The expected digest is computed once at startup. Decorators are declared via `declare module 'fastify'`. |
| `plugins/rate-limit.ts` | Registers `@fastify/rate-limit` with `global: false`, `redis: rateLimit client`, `nameSpace: 'iot-api-rl:'`, `max: RATE_LIMIT_MAX`, `timeWindow: RATE_LIMIT_WINDOW_MS`, `skipOnError: false`, and headers including `retry-after` on 429 (FR-5.1.6, FR-5.1.7). It exports `webhookRateLimitHook(fastify)`, which wraps `fastify.rateLimit({ keyGenerator })`. The key is `` `key:${apiKeyDigest hex}` `` only when the request is **authenticated**, otherwise `` `ip:${request.ip}` ``. A wrong key therefore lands in the IP bucket and can't spread brute force across digests (OWASP API4:2023, ASVS V2.2.1). The wrapper rethrows errors carrying a 4xx `statusCode` (the 429, with its headers) unchanged, converts only errors for which `isValkeyUnavailable(err)` is true into `ServiceUnavailableError`, giving 503 (FR-5.1.7), and rethrows anything else unchanged (500). The 429 body is `{ error: 'rate_limited', retry_after_seconds }`. |
| `plugins/queue-ui.ts` | Registered only when `QUEUE_UI_ENABLED`. An encapsulated child plugin registers `@fastify/basic-auth`. Its `validate` compares SHA-256 digests of the user and password against the configured ones with `digestEquals` (both are checked, no short-circuit), uses `authenticate: { realm: 'iot-api-queues' }`, and adds `onRequest: fastify.basicAuth` (FR-5.4.2). It mounts the Bull Board `FastifyAdapter` with `setBasePath('/admin/queues')` over the API's queue. An `onSend` hook in this scope replaces helmet's CSP with the policy Bull Board needs (`default-src 'self'`; `script-src 'self'`; `style-src 'self' 'unsafe-inline'` plus Bull Board's font origins; `img-src 'self' data:`). The builder narrows it to what the pinned Bull Board version loads (FR-5.1.2). |
| `routes/webhook.ts` | `POST /api/webhook/tive` with `onRequest: [markApiKey, webhookRateLimitHook, requireApiKey]` in that order. All three run before body parsing, so an unauthenticated malformed body gets 401, not 400. It also sets `schema.body` to the Tive schema, `validatorCompiler` from `validation/tive.ts`, and response schema 202 `{ status: 'accepted', job_id }`. The handler calls `enqueueTivePayload` and replies 202 (FR-5.1.1, FR-5.2.5). Being route-scoped is what exempts every other route from auth and rate limiting (FR-5.1.9). |
| `routes/health.ts` | `GET /health` → 200 `{ status: 'ok' }` (FR-5.4.4). `GET /ready` → the readiness client's `ping()` succeeds within a timeout → 200 `{ status: 'ready' }`, otherwise 503 `{ status: 'unavailable', checks: { valkey: 'down' } }`. The ping promise gets a no-op `.catch` before it is raced against the timer, and the timer is cleared on either outcome, so a ping that rejects after the timeout is not an unhandled rejection. PostgreSQL is not checked (FR-5.4.5). |
| `app.ts` | `buildApp(config, deps?)` returns an unstarted Fastify instance, so tests can inject clients, a queue name and a rate-limit `nameSpace` (tests pass per-run unique values so they never touch the compose stack's real queue or buckets). It uses `bodyLimit: 1048576` (FR-5.1.2), `trustProxy`, and the logger options. It registers `@fastify/helmet` globally (FR-5.1.2), the error handler, rate-limit, queue-ui, health and webhook routes. `onClose` hooks close the queue and both Valkey clients. |
| `server.ts` | Loads `loadApiConfig()`, builds and listens on `HOST:PORT`. On SIGTERM and SIGINT it calls `app.close()`, which drains connections and runs the `onClose` hooks. A 10 s guard forces exit 1 (FR-5.4.6). |
| `worker/persist.ts` | `persistReading(db, rows, overrides?)` runs in a single `db.transaction` (FR-5.3.12). It inserts the sensor with `.onConflictDoNothing({ target: [deviceImei, timestamp] }).returning({ id, uuid })`. With zero rows it returns `{ status: 'duplicate' }`. Otherwise it inserts the location with `sensor_id = id` and returns `{ status: 'stored', sensor_uuid, location_uuid }` (FR-5.3.11, FR-5.3.13). `overrides` (`sensorUuid`, `locationUuid`, `locationSensorId`) is a function parameter used only by tests: the first two replace the database-generated UUIDs, and `locationSensorId` makes the location row reuse an existing sensor's `id`, which is what forces a real `uq_paxafe_locations_sensor_id` collision. It is never read from job data, so a webhook caller can't choose UUIDs or links. |
| `worker/processor.ts` | `createProcessor({ db, logger, persistOverrides? })` returns `async (job) => …`; `persistOverrides` is test-only, forwarded to `persistReading` and never taken from `job.data`. It calls `toPaxafe(job.data)`, validates both DTOs, and throws `UnrecoverableError('paxafe_validation_failed')` on failure (FR-5.3.14). It then flattens and calls `persistReading` inside `try/catch`. When `persistReading` returns `{ status: 'duplicate' }` (zero rows from `ON CONFLICT DO NOTHING`), the processor logs at `info` and returns it (FR-5.3.13). The catch calls the pure `classifyPersistError(err)`, which takes `const pgErr = err.cause ?? err`. If `pgErr.code === '23505'`: constraint `uq_paxafe_sensors_imei_ts` or `uq_paxafe_locations_imei_ts` is `duplicate` (logged at `info`, job returns `{ status: 'duplicate' }`); constraint `uq_paxafe_sensors_uuid`, `uq_paxafe_locations_uuid` or `uq_paxafe_locations_sensor_id` is `unrecoverable` (throws `UnrecoverableError`). Anything else is `retry` and is rethrown so BullMQ retries it (FR-5.3.13). Logs carry `job_id`, `device_imei` and `timestamp`, never the full payload. |
| `worker.ts` | Loads `loadWorkerConfig()` and creates the db and worker Valkey client. At startup it checks `SELECT 1` and `PING`, exiting 1 if either fails (FR-5.4.5). It starts `new Worker(TIVE_QUEUE, processor, { connection, concurrency: WORKER_CONCURRENCY })`, logs `failed` and `error` events, and starts the lifecycle watchdog (below). On SIGTERM and SIGINT it runs `watchdog.stop()` (which runs `clearInterval`), then `worker.close()`, then `pool.end()`, then `connection.quit()`, with a 10 s guard (FR-5.4.6). |
| `worker/watchdog.ts` | `startWatchdog({ worker, checks, logger, intervalMs = 5000 })` returns `{ stop() }`. Every tick it runs `checks` (`SELECT 1` on the pool and `PING` on the worker connection, each raced against a 2 s timer with a no-op `.catch` on the check promise). A tick is skipped while the previous one is still running, so checks never overlap. If the result is unhealthy and `!worker.isPaused()`, it calls `worker.pause(true)` (`doNotWaitActive`, so the tick doesn't block on active jobs stuck on PostgreSQL) and logs `warn`; if healthy and `worker.isPaused()`, it calls `worker.resume()` and logs `info`. A failing `pause` or `resume` is caught and logged, and retried on the next tick. Paused jobs stay in Valkey, so an outage buffers work instead of spending retry attempts. `stop()` sets a stopped flag, clears the interval and awaits any tick in flight; a tick that finishes after `stop()` makes no toggle (A15). |

### sender (`/workspace/iot-sender`)

| File | What it holds |
|---|---|
| `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.js` | ESM, Node 26, exact-pinned dependencies (`zod`, plus dev dependencies `typescript`, `vitest`, `eslint`). Scripts: `build`, `send` (`node --env-file-if-exists=.env dist/cli.js`, so a copied `.env` is read natively and externally set variables win), `test`, `typecheck`, `lint`. `fetch`, `AbortSignal.timeout` and `util.parseArgs` are built in, so there are no HTTP or CLI dependencies. |
| `data/sample-tive-payloads.json` | The provided samples, committed verbatim. |
| `src/config.ts` | zod-validated `API_URL`, `TIVE_API_KEY` and `REQUEST_TIMEOUT_MS`. Fails with variable names only. |
| `src/payloads.ts` | `loadPayloads(path)` reads the file and returns `{ name, payload }[]` from `.payloads[]`, one per entry's `name` and `payload` (FR-5.5.1; see A9). An unreadable, unparseable or differently shaped file exits 1 with a message. |
| `src/send.ts` | `sendPayload({ name, payload }, config)` POSTs JSON to `new URL('/api/webhook/tive', API_URL)`, so a trailing slash on `API_URL` can't produce `//api/webhook/tive`, with `x-api-key` and `signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)` (FR-5.5.2). It returns `{ name, outcome, status?, jobId?, detail?, durationMs }` where `outcome` is `accepted` (202, FR-5.5.3), `rate_limited` (429, `detail` shows the `Retry-After` header value), `rejected` (any other HTTP response, `detail` is the body's `error` field) or `failed` (timeout or network error, `detail` is `timeout after N ms` or the error message). It never throws (FR-5.5.4). |
| `src/summary.ts` | `renderSummary(results)` returns the table text shown under UI states, with the sample name and the four outcome totals. |
| `src/cli.ts` | Parses `--file <path>`, defaulting to `data/sample-tive-payloads.json`. Sends payloads sequentially, prints one progress line per payload, then the summary. Exits 0 only if every outcome is `accepted`, otherwise 1. The API key is never printed. |
| `.env.example`, `README.md` | Configuration, how to run against the compose stack, and what the summary shows. The README states that the default sample file deliberately contains invalid payloads (out-of-range coordinates, string numbers, a missing `DeviceId`, a seconds-valued `EntryTimeEpoch`), so 400 rejections and exit code 1 are expected for it. |

## Data model and migrations

One migration, `drizzle/0000_init.sql`, creates both tables. It is additive and has nothing to drop.

**`paxafe_sensors`**: `id bigserial PK` (`mode: 'number'`), `uuid uuid NOT NULL DEFAULT uuidv7()` (``sql`uuidv7()` ``, not `.defaultRandom()`), `device_id text`, `device_imei text NOT NULL`, `timestamp bigint NOT NULL` (`mode: 'number'`), `provider text NOT NULL`, `type text NOT NULL`, `temperature`, `humidity`, `light_level`, `accelerometer_x/_y/_z`, `accelerometer_magnitude` (all `double precision NULL`).

**`paxafe_locations`**: `id bigserial PK` (`mode: 'number'`), `uuid uuid NOT NULL DEFAULT uuidv7()` (``sql`uuidv7()` ``), `sensor_id bigint NOT NULL` (`mode: 'number'`) with FK `fk_paxafe_locations_sensor_id` → `paxafe_sensors(id)`, `device_id text`, `device_imei text NOT NULL`, `timestamp bigint NOT NULL` (`mode: 'number'`), `provider text NOT NULL`, `type text NOT NULL`, `latitude double precision NOT NULL`, `longitude double precision NOT NULL`, `location_accuracy integer NULL`, `location_accuracy_category text NULL`, `location_source text NULL`, `full_address text NULL`, `battery_level integer NULL`, `cellular_dbm double precision NULL`, `wifi_access_points integer NULL`.

**Constraints and indexes** (names are load-bearing for the worker's classification): `uq_paxafe_sensors_uuid`, `uq_paxafe_locations_uuid`, `uq_paxafe_sensors_imei_ts (device_imei, timestamp)`, `uq_paxafe_locations_imei_ts (device_imei, timestamp)` and `uq_paxafe_locations_sensor_id (sensor_id)`, all unique. Non-unique `ix_paxafe_sensors_device_ts` and `ix_paxafe_locations_device_ts` on `(device_id, timestamp)`.

**Time:** `timestamp` is the device's epoch milliseconds, stored as given. Epoch time is UTC by definition and is converted only for display. No other date or time columns are added.

## API contract

`POST /api/webhook/tive`: header `x-api-key`, `Content-Type: application/json`, body is one Tive object of 1 MB or less.

| Status | Body | When |
|---|---|---|
| 202 | `{ "status": "accepted", "job_id": "tive-<64 hex>" }` | Enqueued, already queued, retried from failed, or already completed (no-op) |
| 400 | `{ "error": "validation_failed", "message": "<ajv path + message>" }` | Schema failure, array body, malformed or empty JSON, missing `DeviceId`, `DeviceName`, `EntryTimeEpoch` or `Location`, `EntryTimeEpoch` below the ms floor, missing or out-of-range lat/long |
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
  <div>Sending 4 payloads to http://localhost:3000/api/webhook/tive</div>
  <div>[1/4] accepted 202 tive-3f9a…c21e (84 ms)</div>
  <div>[2/4] rejected 400 validation_failed (12 ms)</div>
  <div>[3/4] rate_limited 429 Retry-After: 30 (4 ms)</div>
  <div>[4/4] failed timeout after 5000 ms</div>
  <table class="mt-3 w-full border border-gray-400">
    <thead class="bg-gray-200">
      <tr><th class="px-2 text-left">#</th><th class="px-2 text-left">Name</th><th class="px-2 text-left">Device</th><th class="px-2 text-left">EntryTimeEpoch</th><th class="px-2 text-left">Outcome</th><th class="px-2 text-left">Status</th><th class="px-2 text-left">Detail</th><th class="px-2 text-left">Duration (ms)</th></tr>
    </thead>
    <tbody>
      <tr><td class="px-2">1</td><td class="px-2">Standard Payload</td><td class="px-2">863257063350583</td><td class="px-2">1739215646000</td><td class="px-2">accepted</td><td class="px-2">202</td><td class="px-2">tive-3f9a…c21e</td><td class="px-2">84</td></tr>
      <tr><td class="px-2">2</td><td class="px-2">Seconds Epoch</td><td class="px-2">863257063350583</td><td class="px-2">1739561246</td><td class="px-2">rejected</td><td class="px-2">400</td><td class="px-2">validation_failed</td><td class="px-2">12</td></tr>
      <tr><td class="px-2">3</td><td class="px-2">Burst Payload</td><td class="px-2">863257063350591</td><td class="px-2">1739216246000</td><td class="px-2">rate_limited</td><td class="px-2">429</td><td class="px-2">Retry-After: 30</td><td class="px-2">4</td></tr>
      <tr><td class="px-2">4</td><td class="px-2">Slow Payload</td><td class="px-2">863257063350591</td><td class="px-2">1739216546000</td><td class="px-2">failed</td><td class="px-2">—</td><td class="px-2">timeout after 5000 ms</td><td class="px-2">5001</td></tr>
    </tbody>
  </table>
  <div class="mt-3">Succeeded: 1   Rejected: 1   Rate-limited: 1   Failed: 1</div>
</div>
```

`Outcome` is `accepted` for 202, `rate_limited` for 429 (Detail shows the `Retry-After` value), `rejected` for any other HTTP response (Status is the code and Detail is the body's `error`, for example `401` / `unauthorized`), and `failed` for a timeout or network error (Status is `—`). The Name column is the sample's `name` from the file. The full `job_id` is printed. It's shortened here only to fit.

## Configuration

All variables are new, read only through `config/env.ts` (api) or `src/config.ts` (sender), and listed in each repo's `.env.example`. The api's variables are required per process: the API process (`loadApiConfig`) needs `NODE_ENV` to `QUEUE_UI_PASSWORD` except `POSTGRES_*`, `DATABASE_POOL_MAX` and `WORKER_CONCURRENCY`; the worker (`loadWorkerConfig`) needs the shared Valkey variables, `POSTGRES_*`, `DATABASE_POOL_MAX` and `WORKER_CONCURRENCY`; `migrate` (`loadMigrateConfig`) needs `POSTGRES_*` only. `.env.example` uses `localhost` addresses for native runs; compose overrides `POSTGRES_HOST` and `VALKEY_URL` for `api`, `worker` and `migrate`.

**api**
- `NODE_ENV`: setting, runtime mode (sandbox: `development`)
- `HOST`: setting, listen address (sandbox: `0.0.0.0`)
- `PORT`: setting, listen port (sandbox: `3000`)
- `LOG_LEVEL`: setting, Pino level (sandbox: `info`)
- `TRUST_PROXY`: setting, Fastify `trustProxy` value: `true`, `false`, a hop count or comma-separated CIDRs (sandbox: `false`)
- `TIVE_API_KEY`: secret, the shared key Tive sends in `x-api-key`
- `POSTGRES_HOST`: setting, database host (sandbox: `localhost`; compose sets `postgres`)
- `POSTGRES_PORT`: setting, database port (sandbox: `5432`)
- `POSTGRES_USER`: setting, database role (sandbox: `iot`)
- `POSTGRES_PASSWORD`: secret, database role password, also used by the postgres container
- `POSTGRES_DB`: setting, application database (sandbox: `iot`)
- `POSTGRES_TEST_DB`: setting, test database created by `init.sh` (sandbox: `iot_test`)
- `DATABASE_POOL_MAX`: setting, `pg` pool size (sandbox: `10`)
- `VALKEY_URL`: setting, Valkey address without credentials (sandbox: `redis://localhost:6379`; compose sets `redis://valkey:6379`)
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

1. **api**: ships first and stands alone. Compose runs the `migrate` service, which creates both tables (initial and additive), before the worker starts. The API itself needs only Valkey, and its config requires no PostgreSQL variables.
2. **console**: no change.
3. **sender**: ships after the api, since it only calls the existing `POST /api/webhook/tive` contract. Released before the api, it would just report connection failures and wouldn't break anything.

The release is revertible because there's no prior schema or data. No browser frontend is involved, so there are no open tabs during deploy. During an API restart, Tive or the sender may see connection errors or 503s and retry. No accepted write is lost beyond the documented AOF window.

## Test plan

Vitest in both repos. The **unit** project needs no services. **Integration** uses compose Valkey and `POSTGRES_TEST_DB`.

**api unit**
- Sample expectations: `tests/fixtures/sample-expectations.ts` lists every sample `name` in the fixture file with `accepted` or `rejected_400`, and a test fails if a fixture name is missing from it or an expectation names no sample. The samples known to be deliberately dirty are `rejected_400`: out-of-range coordinates (lat `95.0`, lon `-200.0`), numeric strings where numbers are required, a missing `DeviceId`, the seconds-valued `Biologics Replenishment Shipment` (`1739561246`), and the two entries that repeat the first payload's key but also have bad coordinates. The builder confirms the rest against the full file. For `accepted` samples, `toPaxafe` yields the expected sensor and location DTOs and both pass the PX validators. For `rejected_400` samples, the compiled Tive validator rejects them. Valid duplicate-key cases do not come from the invalid samples: `tests/fixtures/duplicates.ts` holds a valid payload and a second valid payload with the same `(DeviceId, EntryTimeEpoch)` for the enqueue and worker tests.
- `toPaxafe` (using accepted samples and small inline payloads): missing optional fields (Temperature, Humidity, Light, Accelerometer, Battery, Cellular, Accuracy, Wifi count, FormattedAddress) become `null`. `0` and `0.0` are preserved. `provider` and `type` are constant. `location_accuracy_category` is always `null`. `timestamp` is unchanged in ms. A fractional `Accuracy.Meters` or `Battery.Percentage` is rounded to an integer.
- `normalizeLocationSource`: covers `" GPS "`, `"wifi"`, `"Cell"`, an unknown value, missing and non-string input.
- Tive validator: compiles against the committed vendor schema (registered as `tive-incoming`, so its `$schema`/`$id`/`$ref` resolve); a valid sample passes; each of missing `DeviceId`, `DeviceName`, `Location`, `Latitude`, `Longitude`, an `EntryTimeEpoch` below `1e12` or fractional, lat/long out of range, and an array body is rejected; `Latitude: 0` and `Longitude: 0` pass.
- `isValkeyUnavailable`: true for ioredis connection, timeout and offline-queue errors, socket error codes and a `ReplyError` `OOM`; false for `TypeError`.
- `classifyPersistError`: a raw `pg` error and a `DrizzleQueryError` with `cause` classify the same; `23505` on the imei/timestamp constraints is `duplicate`, on the uuid and `sensor_id` constraints `unrecoverable`, and any other error (including a non-`23505` code) is `retry`.
- Watchdog (fake `worker` with `isPaused`/`pause`/`resume` spies and stubbed checks, fake timers): an outage calls `pause(true)` exactly once across several ticks; recovery calls `resume()` exactly once; healthy ticks make no calls; a slow check is not overlapped by the next tick; a rejecting `pause` is retried on the next tick; `stop()` clears the interval, and a tick finishing after `stop()` makes no toggle.
- Logger: the configured Pino options write a log object with `req.headers['x-api-key']` and `req.headers.authorization` to an in-memory stream and both appear as `[REDACTED]` (Fastify's default request serializer doesn't log headers, so the test targets the logger directly).
- `jobIdFor`: deterministic, `tive-` + 64 hex characters, and different for a different IMEI or timestamp.
- `digestEquals` and `markApiKey`: correct key, wrong key, wrong length, missing header, array header.
- Env config: `TRUST_PROXY` `'false'` → `false`, unset → `false`, `'true'` → `true`, `'2'` → `2`, a CIDR list → `string[]`. `loadApiConfig` succeeds with no `POSTGRES_*` and no worker variables; `loadWorkerConfig` fails without `POSTGRES_*` and succeeds without `TIVE_API_KEY`; `loadMigrateConfig` needs only `POSTGRES_*`; each loader fails naming its own missing variable (never the value); `QUEUE_UI_ENABLED=true` without credentials fails the API loader.

**api integration** (`buildApp` + `inject`)
- 401 for missing, wrong and array keys. A malformed body with no key gets 401, not 400.
- 400 for schema violation, array body, malformed JSON, empty body, `EntryTimeEpoch` < 1e12, a string where a number is expected (no coercion), missing `DeviceId`, `DeviceName` or `Location`, and missing or out-of-range lat/long.
- 413 `payload_too_large` for a body over 1 MB, and 415 `unsupported_media_type` for `text/plain`, each with the contract's body; a malformed JSON body stays 400.
- 202 with `job_id`, and the job exists in the queue.
- 429 with `Retry-After` after `RATE_LIMIT_MAX`, and the 429 stays a 429 (not a 503) with its headers. An unauthenticated flood gets 429 before 401.
- 503 on the webhook and on `/ready` when the app is built with Valkey clients pointing at an unused port. A stub queue whose `add` rejects with an `OOM` `ReplyError` gives 503. A stub queue that throws `TypeError` gives 500.
- `/health` returns 200 and `/ready` returns 200. A ping that rejects after the readiness timeout causes no unhandled rejection (the test listens for `unhandledRejection`).
- Isolation: each test file builds the app and queue with a unique queue name and rate-limit `nameSpace`, and removes its queue and bucket keys in `afterAll`.
- `/admin/queues` returns 401 without credentials and 200 with them.
- `enqueueTivePayload`: a redelivery of a failed job moves it back to waiting, including two concurrent redeliveries. A redelivery of a completed job is a no-op that returns the same `job_id`.

**api worker** (real test DB; the tests call the processor directly with a fake job; `beforeEach` runs `TRUNCATE paxafe_locations, paxafe_sensors RESTART IDENTITY`, one statement naming both tables so the foreign key doesn't block it)
- Processing an accepted full sample stores one sensor and one location linked by `sensor_id`, with distinct PostgreSQL-generated UUIDv7s (version nibble `7`). The test reads both rows back and asserts every nested DTO value reached its column: sensor `device_id`, `device_imei`, `timestamp`, `provider`, `type`, `temperature`, `humidity`, `light_level`, `accelerometer_x/_y/_z/_magnitude`; location `device_id`, `device_imei`, `timestamp`, `provider`, `type`, `latitude`, `longitude`, `location_accuracy`, `location_accuracy_category` (null), `location_source`, `full_address`, `battery_level`, `cellular_dbm`, `wifi_access_points`. A minimal payload stores `null` for every optional column, and `0` readings are stored as `0`.
- The same `(device_imei, timestamp)` processed again (the valid duplicate fixture) returns `{ status: 'duplicate' }`, logs at `info`, and leaves one row each.
- Real collisions through the processor's test-only `persistOverrides`: a `sensorUuid` or `locationUuid` equal to an existing row's, and a `locationSensorId` equal to an existing location's sensor (with a different timestamp, so only that constraint fails), each raise a real `23505` that the processor turns into `UnrecoverableError`; the test also asserts the constraint name it saw and that the transaction left no partial row.
- Any other DB error is rethrown as a plain error, so BullMQ retries it (the pure classifier cases are in api unit).
- A DTO that fails PX validation throws `UnrecoverableError`.

**sender**
- `loadPayloads` returns each `.payloads[]` entry's `name` and inner `payload`; a file of any other shape exits 1.
- `sendPayload`, against a local `node:http` test server: 202 is `accepted`; 401, 400 and 503 are `rejected` with the body's `error` as detail; 429 is `rate_limited` with the `Retry-After` value in detail; a server that never responds is `failed` with the timeout; a refused connection is `failed`. None of these throw. The request path is `/api/webhook/tive` for `API_URL` both with and without a trailing slash.
- `renderSummary`: rows with the sample name, and the four totals.
- CLI: exit code 1 when any outcome isn't `accepted`.

## Assumptions

- **A1.** The four provided schema and sample files are committed verbatim (`iot-api/schemas/`, `iot-api/tests/fixtures/`, `iot-sender/data/`). They aren't in the workspace yet, so DTO nesting and the Tive field paths are built from those files, and the plan's paths (FR-5.3.4, FR-5.3.7, FR-5.3.8) are taken as matching them.
- **A2.** Plan-mandated extra checks (object only, required `DeviceId`, `DeviceName`, `EntryTimeEpoch` and `Location`, ms epoch, lat/long bounds) are layered on as an `allOf` overlay, with the unchanged vendor schema registered via `ajv.addSchema` and referenced by `$ref`, rather than by editing or embedding the provided Tive schema. A seconds-valued epoch is rejected with 400, not converted (engineer's decision).
- **A3.** `EntryTimeEpoch` also gets `maximum: Number.MAX_SAFE_INTEGER`, so BIGINT `mode: 'number'` round-trips exactly.
- **A4.** First write wins for a `(device_imei, timestamp)` pair. A later payload with the same pair but different content is acknowledged with 202 and dropped as a duplicate, consistent with FR-5.2.4 and FR-5.3.13.
- **A5.** A job that's already waiting, active or delayed is treated like a completed job: 202 and no re-add. This is BullMQ's native `jobId` dedupe, which the plan doesn't address.
- **A6.** A PAXAFE DTO that fails its schema is a non-retryable mapping fault (`UnrecoverableError`), visible in Bull Board's failed list for 7 days.
- **A7.** The rate-limit bucket uses the key digest only when the key is valid. A wrong key is bucketed by IP. This is how FR-5.1.3's "authenticated requests" is read.
- **A8.** Valkey runs with `requirepass` (`VALKEY_PASSWORD`) in compose. Credentials stay out of `VALKEY_URL`.
- **A9.** The sample file is `{ description, payloads: [{ name, description, payload }] }` (engineer-confirmed). `loadPayloads` returns each entry's `name` and `payload`, and rejects any other shape.
- **A10.** The sender sends sequentially, because it's a verification tool, not a load generator. The exit code is non-zero on any failure, so it can gate scripts.
- **A11.** Numeric readings (temperature, humidity, light, accelerometer, `cellular_dbm`) are `double precision`. `location_accuracy`, `battery_level` and the WiFi AP count are `integer`, as the PX location schema declares them, and the first two are rounded in the transform. Text fields are `text`, so nothing is truncated.
- **A12.** The data is shipment telemetry, with no personal, health or card data, so NIST SP 800-122, HIPAA and PCI DSS don't apply.
- **A13.** Exact dependency versions are chosen by the builder at build time (current releases supporting Node 26) and locked in `package-lock.json`. The design doesn't fix version numbers.
- **A14.** Default Fastify request logs (status, request ID, IP) are the record of 401 and 429 outcomes. No extra security logging is added.
- **A15.** The worker watchdog runs every 5 s with a 2 s timeout per check, as constants rather than new settings. Pausing leaves jobs in Valkey, so a PostgreSQL outage buffers work instead of consuming the finite retry budget.
- **A16.** Configuration is split per process (API, worker, migrate) rather than making `POSTGRES_*` optional, so each process fails at startup for its own missing dependency variables and never for another process's. The engineer allowed either; a missing optional variable would otherwise only surface later.

## Open questions

None.

## Open risks

- **The provided schemas differ from the plan's field paths** (A1). Mitigation: unit tests check every provided sample against its expected outcome (accepted samples through `toPaxafe` and the PX validators, invalid samples rejected), so any mismatch fails CI rather than surfacing at runtime.
- **Rate-limit plugin and ioredis internals.** The 503 mapping relies on store errors propagating from the `fastify.rateLimit()` hook with `skipOnError: false`, and `isValkeyUnavailable` matches ioredis error classes and messages. Mitigation: the "503 on Valkey down" and `OOM` integration tests and the classifier unit test pin this behavior against the locked plugin and ioredis versions.
- **Bull Board CSP.** A policy that's too strict blanks the dashboard; one that's too loose weakens it. Mitigation: the CSP override is scoped to `/admin/queues` only, and the builder verifies it by loading the dashboard. The UI is disabled by default outside local development.
- **Valkey AOF `everysec`** can lose up to about 1 s of already-acknowledged jobs on a Valkey crash. Mitigation: this is documented in the README, and Tive redeliveries are deduplicated safely.
- **Completed-job retention (24 h / 1000)** means a late redelivery re-enqueues. Mitigation: the worker's `ON CONFLICT … DO NOTHING` makes it a `duplicate` no-op.
- **Single static API key.** Rotating it requires a restart and a coordinated change on Tive's side. Mitigation: documented in the README. It's within the plan's single-key scope.
