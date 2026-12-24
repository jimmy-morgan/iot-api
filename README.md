# iot-api

Receives Tive webhook payloads, queues them, transforms them to the PAXAFE sensor and location formats and stores each device once and each reading once in PostgreSQL.

```
Tive ──POST /api/webhook/tive──▶ api ──BullMQ job──▶ Valkey ──▶ worker ──▶ PostgreSQL
                                   │ auth, rate limit, validate        │ transform, validate, persist
                                   └─ 202 { status, job_id }           └─ idempotent on (device_id, timestamp)
```

- **api** (`src/server.ts`) authenticates, rate-limits and validates each request, enqueues it and answers `202` right away. The webhook only needs Valkey, so it keeps accepting readings while PostgreSQL is down; the read-only inspection endpoints read PostgreSQL.
- **worker** (`src/worker.ts`) maps each job to the PAXAFE DTOs, validates them against the PAXAFE schemas, then upserts the device and writes the reading and its JSON documents in one transaction.
- **migrate** (`src/db/migrate.ts`) applies the committed SQL migrations and exits.

## Setup

Requirements: Docker with Compose, and Node 26 for native runs and tests.

```sh
cp .env.example .env      # then fill in TIVE_API_KEY, POSTGRES_PASSWORD, VALKEY_PASSWORD, QUEUE_UI_PASSWORD
docker compose up --build
```

Compose starts PostgreSQL 18 with PostGIS (built from `docker/postgres/Dockerfile`), Valkey 8.1, the one-shot `migrate` service, the API on `http://localhost:3000` and the worker (which waits for `migrate` to finish). Every process checks its configuration at startup and exits naming any missing or invalid variable; blank secrets are refused.

Native runs read `.env` through `--env-file-if-exists`; variables already set in the environment win:

```sh
npm ci
docker compose up -d postgres valkey
npm run build && npm run migrate
npm start            # API
npm run worker       # worker, in another terminal
```

`npm run build` only transpiles `src/` to `dist/` with esbuild, which keeps it fast and light on memory; `npm run typecheck` does the type checking.

### Configuration

All variables are listed in `.env.example`. Each process requires only its own:

| Process | Variables |
|---|---|
| API | `HOST`, `PORT`, `TRUST_PROXY`, `TIVE_API_KEY`, `VALKEY_*`, `POSTGRES_*`, `DATABASE_POOL_MAX`, `RATE_LIMIT_*`, `JOB_ATTEMPTS`, `JOB_BACKOFF_MS`, `QUEUE_UI_*` |
| worker | `VALKEY_URL`, `VALKEY_PASSWORD`, `VALKEY_CONNECT_TIMEOUT_MS`, `POSTGRES_*`, `DATABASE_POOL_MAX`, `WORKER_CONCURRENCY` |
| migrate | `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` |

`NODE_ENV` (default `production`) and `LOG_LEVEL` (default `info`) are optional everywhere. `JOB_ATTEMPTS` counts the first run, so `JOB_ATTEMPTS=6` is 1 run plus 5 retries with exponential backoff starting at `JOB_BACKOFF_MS`; it has no default.

The API key is a single static secret: rotating it means changing `TIVE_API_KEY`, restarting the API and updating the key on Tive's side at the same time.

## Migrations

The schema lives in `src/db/schema.ts`; migrations are generated at development time and committed in `drizzle/` (the image copies the folder, so production needs no `drizzle-kit`):

```sh
npm run db:generate -- --name <change>   # after editing src/db/schema.ts
npm run migrate                          # applies pending migrations (compose runs this as the migrate service)
```

The `devices_readings` migration runs `CREATE EXTENSION IF NOT EXISTS postgis`, so the production database needs the PostGIS extension available (RDS and most hosted PostgreSQL offer it), and the migration role must be allowed to create it (a superuser, or `rds_superuser` on RDS). Without it the migration fails and rolls back, leaving the old tables untouched. Compose's database image includes PostGIS; an existing local stack needs the image rebuilt before PostgreSQL is started again:

```sh
docker compose build postgres && docker compose up -d postgres
```

That migration also drops `paxafe_sensors` and `paxafe_locations` after copying them, so it can't be undone by deploying the old code: take a database backup first, stop the old worker, run `migrate`, then start the new API and worker.

## Tests

```sh
npm run test:unit                        # no services needed
docker compose up -d postgres valkey
npm run test:integration                 # uses the published ports 5432 and 6379
```

Integration tests run against `POSTGRES_TEST_DB` and refuse to start when it is unset, empty or equal to `POSTGRES_DB`, because they migrate and truncate it. `docker/postgres/init.sh` creates that database, but only when the PostgreSQL volume is first initialized and only when `POSTGRES_TEST_DB` is set and differs from `POSTGRES_DB`. With an existing volume, create it once by hand:

```sh
docker compose exec postgres psql -U iot -d iot -c 'CREATE DATABASE iot_test OWNER iot'
```

Each integration test file uses its own queue name and rate-limit namespace and removes them afterwards, so it never touches the stack's real queue.

## API

`POST /api/webhook/tive` with header `x-api-key`, `Content-Type: application/json` and one Tive object (1 MB at most).

| Status | Body | When |
|---|---|---|
| 202 | `{ "status": "accepted", "job_id": "tive-<64 hex>" }` | Queued, already queued, a failed job requeued, or an already completed job (no-op) |
| 400 | `{ "error": "validation_failed", "message": "..." }` | Schema violation, array body, malformed or empty JSON, missing or empty `DeviceId`/`DeviceName`, a `DeviceName` over 255 characters, `EntryTimeEpoch` below 1e12 (seconds instead of milliseconds), missing or out-of-range coordinates, fractional, negative or above-2147483647 `WifiAccessPointUsedCount` (the `integer` column's range) |
| 401 | `{ "error": "unauthorized" }` | Key missing, wrong or repeated |
| 413 | `{ "error": "payload_too_large" }` | Body over 1 MB |
| 415 | `{ "error": "unsupported_media_type" }` | Media type other than `application/json` (parameters such as `charset` and letter case are ignored), or no `Content-Type` |
| 429 | `{ "error": "rate_limited", "retry_after_seconds": n }` and `Retry-After` | Bucket exceeded |
| 503 | `{ "error": "service_unavailable" }` | Valkey unreachable, full or too slow |
| 500 | `{ "error": "internal_error" }` | Unexpected error |

Checks run in this order, all before the body is read: API key, rate limit, 401 for a bad key, 415 for a non-JSON media type. An unauthenticated request therefore gets 401 (or 429) rather than 400 or 415, and an oversized non-JSON body gets 415 rather than 413. Every response carries an `x-request-id` header matching the request ID in the logs.

### Inspecting results

The webhook answers before the worker runs, so these read-only endpoints show over HTTP that a reading was transformed, stored and deduplicated. They take the same `x-api-key` and spend the same rate-limit bucket as the webhook.

| Route | 200 body |
|---|---|
| `GET /api/jobs/:job_id` | `{ job_id, state, outcome }`: `state` is `waiting`, `active`, `completed` or `failed`; `outcome` is `stored` (with `device_uuid` and `reading_uuid`), `duplicate`, `failed` (with `failure_reason`) or `null` while it runs |
| `GET /api/readings?limit=N` | `{ readings: [...] }`, the most recently stored first; `limit` 1–100, default 20 |
| `GET /api/readings/:uuid` | one reading |
| `GET /api/devices/:imei/readings?limit=N` | `{ readings: [...] }`, that device's newest `timestamp` first |

A reading holds its columns, `location` as GeoJSON from `ST_AsGeoJSON` (`null` without a fix), its `device` (`uuid`, `imei`, `name`, `provider`, `type`, `first_seen_at`, `last_seen_at`) and its `payloads` (`tive_payload`, `paxafe_sensor`, `paxafe_location`). A malformed job ID, UUID, IMEI or `limit` is 400 `validation_failed`, an unknown one 404 `{ "error": "not_found" }`, and an unreachable Valkey (jobs) or PostgreSQL (readings) 503. A failed job reports only the worker's own reason codes; anything else is `persist_failed`.

```sh
curl -s -H "x-api-key: $TIVE_API_KEY" http://localhost:3000/api/jobs/tive-<64 hex>
curl -s -H "x-api-key: $TIVE_API_KEY" 'http://localhost:3000/api/readings?limit=5'
curl -s -H "x-api-key: $TIVE_API_KEY" http://localhost:3000/api/readings/<uuid>
curl -s -H "x-api-key: $TIVE_API_KEY" 'http://localhost:3000/api/devices/863257063350583/readings?limit=10'
```

### Health

`GET /health` always answers 200 (liveness). `GET /ready` answers 200 when Valkey responds and 503 otherwise; PostgreSQL is deliberately not checked, so the API keeps buffering readings during a database outage.

### Bull Board

With `QUEUE_UI_ENABLED=true` (the default in `.env.example` and compose) the queue dashboard is served at `http://localhost:3000/admin/queues` behind HTTP Basic auth (`QUEUE_UI_USER` / `QUEUE_UI_PASSWORD`). The API refuses to start if the UI is enabled without both. It can retry and delete jobs, so treat it as an admin surface and leave it disabled outside local development unless it sits behind your own access controls. Every dashboard request, including a wrong password, counts against a per-IP bucket (`RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS`, separate from the webhook's) checked before Basic auth, so password guessing is answered with 429.

## Data model

- **`devices`**: one row per tracker. `imei` (Tive `DeviceId`, PAXAFE `device_imei`) is unique. `name` (Tive `DeviceName`, PAXAFE `device_id`, at most 255 characters, checked by `ck_devices_name_length`), `provider` and `type` come from the newest reading: they change only when a reading's `timestamp` is strictly newer than `last_seen_at`, so a late or duplicate delivery never overwrites them. `first_seen_at` and `last_seen_at` are the earliest and latest reading's `timestamp`.
- **`readings`**: one row per Tive payload, referencing its device. It holds the sensor values (`temperature`, `humidity`, `light_level`, `accelerometer_*`), the location (`latitude`, `longitude`, `location_accuracy`, `location_accuracy_category`, `location_source`, `full_address`) and the device status (`battery_level`, `cellular_dbm`, `wifi_access_points`). `location` is a PostGIS `geography(Point, 4326)` generated from `longitude` and `latitude` (null when either is), with the GiST index `ix_readings_location` for radius queries such as `ST_DWithin(location, ST_MakePoint(lon, lat)::geography, metres)`. `(device_id, timestamp)` is unique (idempotency) and also serves per-device time series.
- **`reading_payloads`**: one row per reading, written in the same transaction: `tive_payload` (the Tive body as accepted; `null` for readings migrated from the old tables), and `paxafe_sensor` and `paxafe_location` (the two PAXAFE objects as validated). It is kept apart from `readings` so the time-series rows stay narrow and the JSON can be purged or archived on its own.

In every table:

- `id` is a `bigserial` for internal joins; `uuid` (`DEFAULT uuidv7()`, time-ordered) is the identifier to share externally.
- `timestamp`, `first_seen_at` and `last_seen_at` are epoch milliseconds (`bigint`), stored as received. Epoch time is UTC by definition.
- Readings are `double precision`, text fields are `text`, `wifi_access_points` is `integer`; missing readings are `NULL` and zeros stay zeros.

## Design decisions

- **Asynchronous ingestion.** The API answers `202` once the job is in Valkey; the worker does the database work. Bursts and PostgreSQL outages are absorbed by the queue instead of turning into webhook failures.
- **Idempotency in two places.** The job ID is `tive-` + SHA-256 of `DeviceId|EntryTimeEpoch`, so a redelivery of a queued or completed reading is a no-op, and a redelivery of a *failed* job requeues it with a fresh retry budget. The worker inserts with `ON CONFLICT (device_id, timestamp) DO NOTHING`, so a reading that outlived job retention is stored once and its job completes as `duplicate`. Completed jobs are kept 24 hours or until the newest 1000, whichever removes them first: while a job is kept, a redelivery gets the same `job_id` back, isn't queued again and its job still shows `stored`. First write wins: a later payload with the same key and different values is acknowledged and dropped.
- **Retries.** Database errors are retried with exponential backoff. Mapping or PAXAFE validation failures and `uuid` collisions on `devices` or `readings` are unrecoverable and go straight to the failed list (kept 7 days). Completed jobs are kept 24 hours (up to 1000), failed jobs 7 days (up to 5000).
- **Worker watchdog.** Every 5 s the worker pings PostgreSQL and Valkey; while either is down it pauses, so an outage leaves jobs waiting instead of spending their retries.
- **Authentication and rate limiting.** The key is compared as SHA-256 digests with `crypto.timingSafeEqual`, so neither the content nor the length leaks through timing. Rate limits are stored in Valkey and shared across API instances; a valid key gets its own bucket, while missing and wrong keys share the caller's IP bucket, so guessing keys can't spread across buckets. When Valkey is unreachable the limiter fails closed with 503. Set `TRUST_PROXY` when running behind a load balancer so the client IP is right.
- **Valkey durability.** Valkey runs with AOF `appendfsync everysec`, so a Valkey crash can lose up to about 1 second of already-acknowledged jobs; Tive's redeliveries are deduplicated safely. `maxmemory-policy noeviction` makes a full Valkey refuse writes (503) rather than silently drop queued jobs.
- **Logs.** Structured JSON from Pino with request IDs; the `x-api-key` and `authorization` headers are redacted and payloads are never logged.
- **Stack.** The ticket's baseline was Lucid ORM on MySQL. This build uses PostgreSQL 18 (native `uuidv7()`, transactional DDL for migrations), Drizzle ORM (typed schema with SQL migrations that run without the CLI in production), Valkey 8.1 (the open-source Redis fork, backing both BullMQ and the shared rate limiter) and Node 26, as agreed with engineering.

## Assumptions

- The provided schemas are committed verbatim in `schemas/` and the samples in `tests/fixtures/`. On top of the Tive schema the API also requires an object body, non-empty string `DeviceId` and `DeviceName`, `EntryTimeEpoch` in milliseconds (≥ 1e12, safe integer), and `Location` with in-range coordinates.
- **Deviation from the provided schemas:** `Location.Accuracy.Meters` and `Battery.Percentage` are stored as received, fractions included. The Tive schema's integer `Battery.Percentage` and the PAXAFE location schema's integer `location_accuracy` and `battery_level` are widened to numbers when loaded (the files themselves stay unchanged); `battery_level` keeps its 0–100 bounds. Downstream consumers that expect integers there may see values like `0.4` or `87.5`.
- A seconds-valued `EntryTimeEpoch` is rejected with 400, not converted.
- `location_accuracy_category` is always `null`; `LocationMethod` maps to `GPS`, `WiFi` or `Cellular` (case and whitespace ignored), anything else to `null`.
- Only `application/json` is accepted; `application/*+json` variants are refused with 415.
- The provided sample file deliberately contains invalid payloads (out-of-range coordinates, numbers sent as strings, missing `DeviceId`, a seconds-valued epoch); those are rejected with 400.
- The data is shipment telemetry with no personal, health or payment data.
