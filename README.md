# iot-api

[![CI](https://github.com/jimmy-morgan/iot-api/actions/workflows/ci.yml/badge.svg)](https://github.com/jimmy-morgan/iot-api/actions/workflows/ci.yml)

Receives Tive webhook payloads, queues them, transforms them to the PAXAFE sensor and location formats and stores each device once and each reading once in PostgreSQL. Payloads that can't be stored are kept in a quarantine for review and replay instead of being dropped.

## For reviewers

- **API:** https://iot-api-aqqt.onrender.com (OpenAPI docs and a try-it console at [`/docs`](https://iot-api-aqqt.onrender.com/docs))
- **Sender:** https://iot-sender.onrender.com ([iot-sender](https://github.com/jimmy-morgan/iot-sender)); the browser asks for a shared password, sent with the API key
- **API key:** sent separately. The one `TIVE_API_KEY` posts readings and reads every inspection route.
- Free Render services sleep after 15 minutes idle. Open `<API>/health` first and allow about a minute for it to wake.

From a clone of this repo:

```sh
API=https://iot-api-aqqt.onrender.com KEY=<api key>
curl -s -X POST "$API/api/webhook/tive" -H "x-api-key: $KEY" -H 'content-type: application/json' \
  --data "$(jq '.payloads[0].payload' tests/fixtures/sample-tive-payloads.json)"      # 202 { job_id }
curl -s -H "x-api-key: $KEY" "$API/api/jobs/<job_id>"                                  # outcome: stored
curl -s -H "x-api-key: $KEY" "$API/api/readings?limit=1" | jq '.readings[0].payloads'  # the two PAXAFE documents
```

**Decisions worth knowing first** (detail under [Design decisions](#design-decisions)):

- **Async ingestion.** The webhook validates, queues to Valkey and answers `202`, so a PostgreSQL outage doesn't fail Tive's deliveries. A worker transforms, validates against the unmodified PAXAFE schemas and stores.
- **Nothing is silently dropped once it is durable.** Schema violations answer `400`, and the body is kept in a quarantine that can be listed and replayed. A different payload for an already stored device and timestamp is kept as a `conflict` instead of overwriting, and a job that can't be stored after its retries is kept as a `dead_letter`. The one window is between the `202` and the worker's write, where the payload lives only in Valkey: see [Valkey durability](#design-decisions) for how big that window is locally and on Render's free plan.
- **Idempotent twice.** The job ID is a hash of the body, and `(device, timestamp)` is unique in the database.
- **Data quality over pass-through.** Temperature sentinels (`327.67`, `-32768`) become `null` with a flag. A reading stamped more than a day ahead of the server clock is rejected, so a device with a bad clock can't freeze its own device record.
- **Matches the PAXAFE examples exactly.** The Tive schema's example becomes the PAXAFE sensor and location examples field for field (tested), including `street: null`: the address is split from Tive's one-line text into locality, state, ZIP and country, and `full_address` keeps the original.

**Not built, on purpose:** forwarding the PAXAFE documents to a downstream system (they are stored and served instead), separate or scoped keys (one test key does everything), partitioning, metrics, and alerting on excursions. [Scaling and next steps](#scaling-and-next-steps) covers how each would fit.

```
Tive ──POST /api/webhook/tive──▶ api ──BullMQ job──▶ Valkey ──▶ worker ──▶ PostgreSQL
                                   │ auth, rate limit, validate        │ transform, validate, persist
                                   ├─ 202 { status, job_id }           ├─ idempotent on (device_id, timestamp)
                                   └─ 400 + quarantine job ──────────▶ └─ quarantined_payloads
```

- **api** (`src/server.ts`) authenticates, rate-limits and validates each request, enqueues it and answers `202` right away. A schema violation answers `400` and hands the body to the quarantine queue. The webhook only needs Valkey, so it keeps accepting readings while PostgreSQL is down; the read-only inspection endpoints read PostgreSQL.
- **worker** (`src/worker.ts`) maps each job to the PAXAFE documents, validates them against the PAXAFE schemas, then upserts the device and writes the reading and its JSON documents in one transaction. It also stores quarantined payloads.
- **migrate** (`src/db/migrate.ts`) applies the committed SQL migrations and exits.

For single-service hosting, `WORKER_IN_PROCESS=true` runs the worker inside the API process and `MIGRATE_ON_START=true` migrates before listening (see [Deployment](#deployment)).

## Setup

**Use Docker.** Docker with Compose is the only requirement for running the stack and the tests. The code targets Node 26, which most machines don't have yet, and the containers bring their own. A native Node install is optional (see below).

```sh
cp .env.example .env      # then fill in TIVE_API_KEY, POSTGRES_PASSWORD, VALKEY_PASSWORD, QUEUE_UI_PASSWORD
docker compose up --build
```

Compose starts PostgreSQL 18 with PostGIS (built from `docker/postgres/Dockerfile`), Valkey 8.1, the one-shot `migrate` service, the API on `http://localhost:3000` and the worker (which waits for `migrate` to finish). Every process checks its configuration at startup and exits naming any missing or invalid variable; blank secrets are refused. Interactive API docs are at `http://localhost:3000/docs`.

Native runs need Node 26. They read `.env` through `--env-file-if-exists`, and variables already set in the environment win:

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
| API | `HOST`, `PORT`, `TRUST_PROXY`, `TIVE_API_KEY`, `VALKEY_*`, `POSTGRES_*`, `DATABASE_POOL_MAX`, `RATE_LIMIT_*`, `JOB_ATTEMPTS`, `JOB_BACKOFF_MS`, `QUEUE_UI_*`, `WORKER_IN_PROCESS`, `WORKER_CONCURRENCY` (when in-process), `MIGRATE_ON_START`, `DOCS_ENABLED` |
| worker | `VALKEY_URL`, `VALKEY_PASSWORD`, `VALKEY_CONNECT_TIMEOUT_MS`, `POSTGRES_*`, `DATABASE_POOL_MAX`, `WORKER_CONCURRENCY` |
| migrate | `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_SSL` |

`NODE_ENV` (default `production`) and `LOG_LEVEL` (default `info`) are optional everywhere. `JOB_ATTEMPTS` counts the first run, so `JOB_ATTEMPTS=6` is 1 run plus 5 retries with exponential backoff starting at `JOB_BACKOFF_MS`; it has no default. `VALKEY_PASSWORD` may be left unset for a Valkey without AUTH (such as Render Key Value on its private network), but not set blank. `POSTGRES_SSL=true` turns on TLS for managed databases that require it. `POSTGRES_STATEMENT_TIMEOUT_MS` (default 15000) and `POSTGRES_LOCK_TIMEOUT_MS` (default 5000) are server-side limits, so PostgreSQL itself cancels a stalled query or a wait on a locked row rather than leaving it to hold a worker or a pool connection; a canceled statement (SQLSTATE 57014 or 55P03) is retried like any transient error. Migrations run without them. `0` turns a limit off.

### API keys

One key, `TIVE_API_KEY`, sent in the `x-api-key` header, authorizes every route: the webhook, the inspection routes and quarantine replay. The mock sender uses the same key. Rotating it means changing it, restarting the API and updating it on Tive's side and in the sender at the same time. In production, Tive's key would be limited to posting, with separate keys for operators and per-tenant keys for reads; the take-home asks for one test key, so this deployment keeps one.

## Migrations

The schema lives in `src/db/schema.ts`. Migrations are generated at development time and committed in `drizzle/`; the image copies the folder, so production needs no `drizzle-kit`:

```sh
npm run db:generate -- --name <change>   # after editing src/db/schema.ts
npm run migrate                          # applies pending migrations (compose runs this as the migrate service)
```

The schema is `0000_init` plus small follow-ups (`0001_dead_letter_stage` adds the `dead_letter` quarantine stage, `0002_quarantine_body_altered` the `body_altered` column, `0003_provider_lookup_and_value_checks` the `providers` lookup table, moving each device's provider into it, and the `CHECK` constraints on `devices.type`, `location_source` and `location_accuracy_category`, `0004_providers_name_and_reading_times` renames `providers.code` to `name`, adds `readings.received_at` and `created_at`, backfilling `created_at` from each existing reading's UUIDv7, and checks `battery_level` is 0–100). It starts with `CREATE EXTENSION IF NOT EXISTS postgis`, so the database needs PostGIS available (RDS, Render, Neon and Supabase offer it), and the migration role must be allowed to create the extension: a superuser, the database owner on Render and Neon, or `rds_superuser` on RDS. Compose's database image includes PostGIS.

## Tests

With Docker only, the tests run in a Node 26 container on the compose network. The anonymous `/app/node_modules` volume keeps the container's Linux packages out of your checkout:

```sh
docker compose up -d postgres valkey
docker run --rm -v "$PWD":/app -v /app/node_modules -w /app node:26-slim sh -c 'npm ci && npm run test:unit'
docker run --rm -v "$PWD":/app -v /app/node_modules -w /app --network iot-api_default \
  -e POSTGRES_HOST=postgres -e VALKEY_URL=redis://valkey:6379 node:26-slim sh -c 'npm ci && npm run test:integration'
```

With Node 26 installed:

```sh
npm run test:unit                        # no services needed
docker compose up -d postgres valkey
npm run test:integration                 # uses the published ports 5432 and 6379
```

Integration tests run against `POSTGRES_TEST_DB` and refuse to start when it is unset, empty or equal to `POSTGRES_DB`, because they migrate and truncate it. `docker/postgres/init.sh` creates that database, but only when the PostgreSQL volume is first initialized and only when `POSTGRES_TEST_DB` is set and differs from `POSTGRES_DB`. With an existing volume, create it once by hand:

```sh
docker compose exec postgres psql -U iot -d iot -c 'CREATE DATABASE iot_test OWNER iot'
```

Each integration test file uses its own queue names and rate-limit namespace and removes them afterwards, so it never touches the stack's real queues.

The transformation tests (`tests/unit/tive-to-paxafe.test.ts`, `tests/unit/samples.test.ts`) check that the Tive schema's example becomes the PAXAFE schemas' examples, and that each of the 13 provided samples is accepted or rejected and maps to documents written out field by field.

CI (`.github/workflows/ci.yml`) runs lint, typecheck, build and unit tests, then the integration tests against the compose PostgreSQL + PostGIS and Valkey, then builds the image, starts the stack, posts a sample and waits for the job to report `stored`.

## API

Every `/api` route takes the `x-api-key` header. The full contract, with request and response schemas, is served as OpenAPI 3.1 at `/docs/json` and as Swagger UI at `/docs` (turn off with `DOCS_ENABLED=false`).

`POST /api/webhook/tive` with header `x-api-key`, `Content-Type: application/json` and one Tive object (1 MB at most).

| Status | Body | When |
|---|---|---|
| 202 | `{ "status": "accepted", "job_id": "tive-<64 hex>" }` | Queued, already queued, a failed job requeued, or an already completed job (no-op) |
| 400 | `{ "error": "validation_failed", "message": "...", "quarantined": true }` | Schema violation (see below); the body is kept in the quarantine. `quarantined` is `false` only if Valkey refused the hand-off |
| 400 | `{ "error": "validation_failed", "message": "..." }` | Malformed or empty JSON (nothing to keep) |
| 401 | `{ "error": "unauthorized" }` | Key missing, wrong or repeated |
| 413 | `{ "error": "payload_too_large" }` | Body over 1 MB |
| 415 | `{ "error": "unsupported_media_type" }` | Media type other than `application/json` (parameters such as `charset` and letter case are ignored), or no `Content-Type` |
| 429 | `{ "error": "rate_limited", "retry_after_seconds": n }` and `Retry-After` | Bucket exceeded |
| 503 | `{ "error": "service_unavailable" }` | Valkey unreachable, full or too slow |
| 500 | `{ "error": "internal_error" }` | Unexpected error |

Schema violations: anything the Tive schema refuses, plus an array body, missing or empty `DeviceId`/`DeviceName`, a `DeviceName` over 255 characters, `EntryTimeEpoch` below 1e12 (seconds instead of milliseconds) or more than 24 hours ahead of the server clock, missing or out-of-range coordinates, numbers sent as strings, and fractional, negative or above-2147483647 `WifiAccessPointUsedCount` (the `integer` column's range).

Checks run in this order, all before the body is read: API key, rate limit, 401 for a bad key, 415 for a non-JSON media type. An unauthenticated request therefore gets 401 (or 429) rather than 400 or 415, never reaches the quarantine, and an oversized non-JSON body gets 415 rather than 413. Every response carries an `x-request-id` header matching the request ID in the logs.

### Inspecting results

The webhook answers before the worker runs, so these read-only endpoints show over HTTP that a reading was transformed, stored and deduplicated. They take the same `TIVE_API_KEY` and share its rate-limit bucket.

| Route | 200 body |
|---|---|
| `GET /api/jobs/:job_id` | `{ job_id, state, outcome }`: `state` is `waiting`, `active`, `completed` or `failed`; `outcome` is `stored` (with `device_uuid` and `reading_uuid`), `duplicate` or `conflict` (with the stored `reading_uuid`), `failed` (with `failure_reason`) or `null` while it runs |
| `GET /api/readings?limit=N` | `{ readings: [...] }`, the most recently stored first; `limit` 1–100, default 20 |
| `GET /api/readings/:uuid` | one reading |
| `GET /api/devices/:imei/readings?limit=N` | `{ readings: [...] }`, that device's newest `timestamp` first |
| `GET /api/shipments/:shipment_id/readings?limit=N` | `{ readings: [...] }`, that shipment's readings across devices, newest `timestamp` first (URL-encode the ID: Tive's contain `/`) |

A reading holds its columns (including `probe_temperature`, `account_id`, `shipment_id` and `quality_flags`), `location` as GeoJSON from `ST_AsGeoJSON` (`null` without a fix), its `device` (`uuid`, `imei`, `name`, `provider`, `type`, `first_seen_at`, `last_seen_at`) and its `payloads` (`paxafe_sensor`, `paxafe_location`, plus `tive_payload` on `GET /api/readings/:uuid` only: the raw body can be up to the 1 MB request limit, so the lists, which return up to 100 readings, leave it out; the PAXAFE documents are small and schema-bounded). A malformed job ID, UUID, IMEI or `limit` is 400 `validation_failed`, an unknown one 404 `{ "error": "not_found" }`, and an unreachable Valkey (jobs) or PostgreSQL (readings) 503. A failed job reports only the worker's own reason codes; anything else is `persist_failed`.

```sh
curl -s -H "x-api-key: $TIVE_API_KEY" http://localhost:3000/api/jobs/tive-<64 hex>
curl -s -H "x-api-key: $TIVE_API_KEY" 'http://localhost:3000/api/readings?limit=5'
curl -s -H "x-api-key: $TIVE_API_KEY" http://localhost:3000/api/readings/<uuid>
curl -s -H "x-api-key: $TIVE_API_KEY" 'http://localhost:3000/api/devices/863257063350583/readings?limit=10'
curl -s -H "x-api-key: $TIVE_API_KEY" 'http://localhost:3000/api/shipments/CL-13686%2FPHARMA-SHIP%2FCOLD-LOGISTICS/readings'
```

### Pipeline health

`GET /api/pipeline` (with the key) answers one view of the whole pipeline, each part checked on its own so the answer still comes back when one is out:

| Field | Meaning |
|---|---|
| `status` | `operational` (Valkey, PostgreSQL and the worker all up), `degraded` (the webhook accepts, but readings would wait in the queue: PostgreSQL down or no worker heartbeat), `down` (Valkey unreachable, so the webhook can't accept) |
| `components` | `api` (`accepting` / `not_accepting`), `valkey` and `postgres` (`connected` / `unreachable`), `worker` (`running` while its heartbeat, written every 5 s, is under 30 s old; `stale` otherwise) and `worker_last_seen_at` |
| `counts` | `stored` (rows in `readings`), and `rejected`, `conflict` and `dead_letter` (deliveries recorded in the quarantine by stage, its `receive_count` summed), read from PostgreSQL so they always match the tables, a manual delete included; and `received` (202s) and `duplicate`, events with no table behind them, counted in Valkey since `counted_since`. `duplicate` covers both a byte-identical redelivery, counted by the webhook because it reuses the existing job and never reaches the worker, and a different body the worker finds equal to the stored reading |
| `queue` | `waiting`, `active`, `delayed` and `failed` jobs |
| `latency_ms` | p95 webhook response time for accepted payloads (from the moment the request arrives, so auth, parsing and validation count) and p95 time from accepted to stored for new readings (duplicates and conflicts left out), over the last 500 of each |
| `valkey_memory` | Valkey's `used_bytes`, `max_bytes` and `used_ratio` from `INFO memory`; past 0.9 the status is *degraded*, since a full Valkey refuses new jobs |

**p95** is the 95th percentile: sort the measurements from fastest to slowest, and 95% of them are at or under the p95; only the slowest 5% take longer. It is reported rather than the average, which a few very slow requests barely move, or the maximum, which one fluke decides, because it says how slow the pipeline is for nearly every request, the unlucky ones included. With 100 requests that mostly take about 200 ms and a few that take 1–2 s, the median is about 200 ms, the p95 perhaps 700 ms and the maximum 2 s.

The route checks the key and then a limit kept in the API process (120 a minute), not the Valkey-backed limiter the other routes use: that one fails closed, and would turn a Valkey outage into a 503 instead of a report of it. The `received` and `duplicate` counters and the latency samples live in Valkey under `pipeline:*`, written fire-and-forget so they never slow a webhook or a job, and start over when Valkey loses its data; a count PostgreSQL can't answer, or Valkey can't, is `null`. A byte-identical redelivery is answered from its existing job, so it counts as received without being processed again.

### Quarantine

Nothing that reaches the API with a valid key is dropped without a trace. Four stages land in `quarantined_payloads`:

| `stage` | When | Replayable |
|---|---|---|
| `validation` | The webhook answered 400 | yes |
| `transform` | The worker couldn't map the payload or its PAXAFE documents failed the PAXAFE schemas (the job fails as `paxafe_transform_failed` / `paxafe_validation_failed`) | yes |
| `conflict` | A reading for the same device and timestamp is already stored with different values; the stored one wins | no |
| `dead_letter` | The worker couldn't store a valid reading: PostgreSQL refused the data itself (a data exception or program limit, `persist_rejected`), or a transient error outlasted every retry (`persist_retries_exhausted`) | yes |

A body is stored once per stage: a repeat delivery increments `receive_count` and moves `last_received_at` instead of adding a row.

| Route | Answer |
|---|---|
| `GET /api/quarantine?limit=N` | `{ quarantined: [...] }`, newest `last_received_at` first; each has `uuid`, `stage`, `reason`, `device_imei`, `entry_time_epoch`, `receive_count`, `first_received_at`, `last_received_at`, `replayed_at`, `replay_job_id` and `body_altered`, but not `body`: a stored body can be up to the 1 MB request limit, so 100 of them could be 100 MB |
| `GET /api/quarantine/:uuid` | one entry, with its `body` |
| `POST /api/quarantine/:uuid/replay` | Validates the stored body again; 202 `{ status, job_id }` and the entry records the job when it now passes (after a rule change, or a deploy that fixes a transform failure), 400 `validation_failed` with the current reason when it still fails, 409 `not_replayable` for a conflict, 409 `body_altered` for a body the quarantine had to change to store it, 404 when unknown |

A corrected payload is simply sent to the webhook again; the quarantined original stays as the record of what arrived.

### Health

`GET /health` always answers 200 (liveness). `GET /ready` answers 200 when Valkey responds and 503 otherwise; PostgreSQL is deliberately not checked, so the API keeps buffering readings during a database outage.

### Bull Board

With `QUEUE_UI_ENABLED=true` (the default in `.env.example` and compose) the queue dashboard is served at `http://localhost:3000/admin/queues` behind HTTP Basic auth (`QUEUE_UI_USER` / `QUEUE_UI_PASSWORD`). The API refuses to start if the UI is enabled without both. It can retry, delete, clean and pause, so treat it as an admin surface. `QUEUE_UI_READ_ONLY=true` removes those actions, and the dashboard refuses them server-side with 405. The Render deployment runs it that way, signed in as user `admin` with the sender's `SENDER_PASSWORD` (one password for both), so it can be shown to reviewers without handing out job controls. Every dashboard request, including a wrong password, counts against a per-IP bucket (`RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS`, separate from the webhook's) checked before Basic auth, so password guessing is answered with 429.

## Transformation

`src/transform/tive-to-paxafe.ts` is a pure function from one Tive payload to the two PAXAFE documents plus what the reading keeps beyond them. The Tive schema's own example maps exactly to the PAXAFE schemas' examples (tested).

| PAXAFE field | From Tive | Rule |
|---|---|---|
| `device_id` / `device_imei` | `DeviceName` / `DeviceId` | |
| `timestamp` | `EntryTimeEpoch` | milliseconds, as received |
| `provider` / `type` | | `Tive` / `Active` |
| `temperature` | `Temperature.Celsius`, else converted from `Fahrenheit` | 2 decimals; a sentinel becomes `null` (below) |
| `humidity` | `Humidity.Percentage` | 1 decimal |
| `light_level` | `Light.Lux` | 1 decimal |
| `accelerometer.x/y/z/magnitude` | `Accelerometer.X/Y/Z/G` | 3 decimals; `null` without an `Accelerometer` |
| `latitude` / `longitude` | `Location.Latitude` / `Longitude` | as received |
| `location_accuracy` | `Location.Accuracy.Meters`, else `Kilometers × 1000`, else `Miles × 1609.344` | integer |
| `location_accuracy_category` | the accuracy in meters | `High` ≤ 100 m, `Medium` ≤ 1000 m, `Low` above, `null` without one |
| `location_source` | `Location.LocationMethod` | `gps`→`GPS`, `wifi`→`WiFi`, `cell`→`Cellular` (case and whitespace ignored), else `null` |
| `address` | `Location.FormattedAddress` | split best-effort into `locality`, `state`, `postal_code` and `country`; `street` is `null`, as in the PAXAFE example; `full_address` is always the original text; `null` without one |
| `battery_level` | `Battery.Percentage` | integer, 0–100 |
| `cellular_dbm` | `Cellular.Dbm` | 2 decimals |
| `wifi_access_points` | `Location.WifiAccessPointUsedCount` | |
| `altitude`, `tilt`, `box_open`, `cellular_network_type`, `cellular_operator` | | `null` (Tive doesn't send them) |

Rounding is half away from zero on the number as written in decimal (`-0.5625` → `-0.563`, as in the PAXAFE example, and `10.075` → `10.08`, although binary floating point stores it as `10.07499…`). Zeros stay zeros and missing readings are `null`.

Beyond the PAXAFE documents the reading keeps `probe_temperature` (`ProbeTemperature`, same rules as `temperature`), `account_id` (`AccountId`), `shipment_id` (`ShipmentId`, else `Shipment.Id`) and `quality_flags`.

**Sentinels.** Tive reports a disconnected or failed temperature sensor as an int16 extreme (`32767`, `-32768`) or that value / 100 (`327.67`, `-327.68`); the samples include `327.67` and `-32768` probe readings. Any temperature outside −200…200 °C (liquid nitrogen is −196 °C) is stored as `null` with the flag `temperature_sentinel` or `probe_temperature_sentinel`, rather than as a reading that would trip every excursion alert. A value converted from Fahrenheit is flagged `temperature_from_fahrenheit` / `probe_temperature_from_fahrenheit`.

## Data model

- **`devices`**: one row per tracker. `imei` (Tive `DeviceId`, PAXAFE `device_imei`) is unique. `name` (Tive `DeviceName`, PAXAFE `device_id`, at most 255 characters, checked by `ck_devices_name_length`), `provider_id` and `type` come from the newest reading: they change only when a reading's `timestamp` is strictly newer than `last_seen_at`, so a late or duplicate delivery never overwrites them. `type` is one of the PAXAFE device types (`Passive`, `Active`, `ELD`, `AIS`, `ADS`), checked by `ck_devices_type`. `first_seen_at` and `last_seen_at` are the earliest and latest reading's `timestamp`.
- **`providers`**: a lookup table of data providers, seeded by migration `0003` with the PAXAFE schemas' provider enum (`Paxafe`, `Tive`, `TagnTrac`, `Others`, `Elpro`, `kn`, `peli`, `tempmate`). `devices.provider_id` references it (indexed by `ix_devices_provider_id`), and the API answers with its `name`, so responses still carry `"provider": "Tive"`. Unlike a device type, a provider is reference data that grows with each integration, so a new one is a row rather than a schema change, and it has room for per-provider details later.
- **`readings`**: one row per Tive payload, referencing its device. It holds the sensor values (`temperature`, `probe_temperature`, `humidity`, `light_level`, `accelerometer_*`), the location (`latitude`, `longitude`, `location_accuracy`, `location_accuracy_category`, `location_source`, `full_address`), the device status (`battery_level`, `cellular_dbm`, `wifi_access_points`), the context (`account_id`, `shipment_id`) and `quality_flags` (`text[]`). Three times are kept apart: `timestamp` is when the tracker recorded the reading (event time, Tive's `EntryTimeEpoch`), `received_at` when the webhook accepted it (the job's enqueue time; a replay sets it to the replay) and `created_at` when the row was written. `received_at − timestamp` is the delay before the platform knew, which is what separates a live excursion alert from a tracker flushing hours of buffered readings after a flight and what an audit asks; `created_at − received_at` is the queue and worker lag. Readings stored before migration 0004 have `created_at` from their UUIDv7 (PostgreSQL 18's `uuid_extract_timestamp`) and `received_at` null, since it was never recorded. `location` is a PostGIS `geography(Point, 4326)` generated from `longitude` and `latitude` (null when either is), with the GiST index `ix_readings_location` for radius queries such as `ST_DWithin(location, ST_MakePoint(lon, lat)::geography, metres)`. `(device_id, timestamp)` is unique (idempotency) and also serves per-device time series; the partial indexes `ix_readings_shipment_ts` and `ix_readings_account_ts` serve per-shipment and per-account time series. `location_source` (`GPS`, `WiFi`, `Cellular`) and `location_accuracy_category` (`High`, `Medium`, `Low`) are `text` with `CHECK` constraints rather than PostgreSQL enum types: they hold values from an external spec, and an enum is awkward to evolve (a new value takes `ALTER TYPE ... ADD VALUE` and can't be used in the transaction that adds it; removing one means rebuilding the type), while a `CHECK` is swapped in one ordinary migration with the same guarantee. Both allow `NULL`. `battery_level` has a `CHECK` for PAXAFE's 0–100 range.
- **`reading_payloads`**: one row per reading, written in the same transaction: `tive_payload` (the Tive body as accepted, unrounded), and `paxafe_sensor` and `paxafe_location` (the two PAXAFE documents as validated). It is kept apart from `readings` so the time-series rows stay narrow and the JSON can be purged or archived on its own.
- **`quarantined_payloads`**: one row per distinct rejected body and stage (`uq_quarantined_payloads_stage_body` on `stage` and the SHA-256 of the body as received, taken before any cleanup, so two deliveries that differ only in what was cleaned stay two rows): `reason`, the `body` as `jsonb` (U+0000 and unpaired surrogates, which PostgreSQL can't store, replaced by U+FFFD; a body nested past 64 levels keeps only its top-level fields), `body_altered` (`sanitized` or `truncated` when either happened, so the stored body isn't what was sent and replay refuses it), `device_imei` and `entry_time_epoch` when the body has usable ones, `receive_count`, `first_received_at` / `last_received_at`, and `replayed_at` / `replay_job_id` once replayed.

In every table:

- `id` is a `bigserial` for internal joins; `uuid` (`DEFAULT uuidv7()`, time-ordered) is the identifier to share externally.
- `timestamp`, `first_seen_at` and `last_seen_at` are device times in epoch milliseconds (`bigint`), stored as received, matching Tive's `EntryTimeEpoch` and PAXAFE's `timestamp`. Epoch time is UTC by definition. Times the system records itself (`readings.received_at` and `created_at`, and the quarantine's) are `timestamptz`.
- Readings are `double precision`, except the integers `location_accuracy`, `battery_level` and `wifi_access_points`; text fields are `text`; missing readings are `NULL` and zeros stay zeros.

### Delivery delay

Comparing device time with system time splits how late a reading was into two parts: the **delivery delay** (`received_at − timestamp`), how long after the tracker recorded it the webhook got it, which covers buffering on the device, coverage gaps and Tive's own delivery; and the **processing lag** (`created_at − received_at`), the time in the queue and the worker. A long delivery delay with a short processing lag is a tracker flushing buffered readings, not a slow pipeline. The conversion is `extract(epoch FROM received_at) * 1000`, because `timestamp` is epoch milliseconds and `received_at` is `timestamptz`.

The latest readings, each with its delays in milliseconds:

```sql
SELECT
  d.imei,
  r.timestamp,
  round(extract(epoch FROM r.received_at) * 1000 - r.timestamp) AS delivery_delay_ms,
  round(extract(epoch FROM r.created_at - r.received_at) * 1000) AS processing_lag_ms
FROM readings r
JOIN devices d ON d.id = r.device_id
WHERE r.received_at IS NOT NULL
ORDER BY r.received_at DESC
LIMIT 20;
```

The last day at a glance, with the p95 of each and the readings that arrived more than an hour after they were recorded:

```sql
SELECT
  count(*) AS readings,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM received_at) * 1000 - timestamp)) AS p95_delivery_delay_ms,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM created_at - received_at) * 1000)) AS p95_processing_lag_ms,
  count(*) FILTER (WHERE extract(epoch FROM received_at) * 1000 - timestamp > 3600000) AS delivered_over_an_hour_late
FROM readings
WHERE received_at > now() - interval '1 day';
```

Readings stored before migration `0004` have no `received_at`, so both queries skip them. A replayed payload gets the replay's time as `received_at`, so its delivery delay includes the time it spent in the quarantine.

## Design decisions

- **Asynchronous ingestion.** The API answers `202` once the job is in Valkey; the worker does the database work. Bursts and PostgreSQL outages are absorbed by the queue instead of turning into webhook failures.
- **Idempotency in two places.** The job ID is `tive-` + SHA-256 of `DeviceId|EntryTimeEpoch|SHA-256(body)`, so an identical redelivery of a queued or completed reading is a no-op, and a redelivery of a *failed* job requeues it with a fresh retry budget. The worker inserts with `ON CONFLICT (device_id, timestamp) DO NOTHING`, so a reading that outlived job retention is stored once and its job completes as `duplicate`. Completed jobs are kept 24 hours or until the newest 1000, whichever removes them first.
- **Conflicts are surfaced, not swallowed.** First write wins, but because the body is part of the job ID, a *different* payload for an already stored device and timestamp reaches the worker. It compares the PAXAFE documents it would write with the stored ones (`jsonb` equality, so key order doesn't matter), and the stored metadata the documents don't carry (`probe_temperature`, `account_id`, `shipment_id`, `quality_flags`): all equal is a `duplicate`, anything different is a `conflict`, logged as a warning, quarantined with the winning reading's UUID and reported by the job.
- **Quarantine instead of loss.** A 400 still tells Tive the payload is wrong, but in cold chain a temperature reading thrown away because one field arrived as `"10.5"` is a compliance gap. The API hands rejected bodies to the worker through their own queue, so the webhook still never needs PostgreSQL; the hand-off is best effort and the 400 says whether it happened. Seconds-valued timestamps and string numbers are quarantined rather than guessed at: converting them silently would hide a firmware or integration fault, and replay covers the case where a rule is later relaxed.
- **Precision follows the PAXAFE contract.** The PAXAFE schemas state the precision of each field and type `location_accuracy` and `battery_level` as integers, so the documents sent downstream are rounded to match and validated against the unmodified schemas. The raw Tive body keeps the full values. The one loosening is inbound: a fractional `Battery.Percentage`, which the Tive schema types as an integer, is accepted and rounded rather than rejecting the whole reading with its temperature.
- **Retries.** Transient database errors are retried with exponential backoff; on the last attempt the payload is quarantined as a `dead_letter` before the job fails, so it outlives the failed list (kept 7 days, up to 5000). Errors that would fail the same way every time (SQLSTATE class 22 data exceptions and 54000 program limits) skip the retries and are dead-lettered at once. Mapping or PAXAFE validation failures are quarantined as `transform`. If the quarantine write itself fails, the job is retried while attempts remain. When PostgreSQL is down for the last attempt too, the job lands in Valkey's failed set with no row anywhere; a reconciler in the worker reads that whole set every minute (in pages, one pass at a time) and writes each such job to the quarantine as a `dead_letter`, counting it in the pipeline's dead letters. Each failure is claimed first with its own expiring Valkey key (`SET NX`), so two workers can't both write it; a process that dies between the write and the claim's confirmation could count a delivery twice, which is the one gap a PostgreSQL-side recovery ID would close. It doesn't remove the job: a redelivery may have just moved it back to waiting, and retention removes it anyway.

  **The limits of that guarantee.** BullMQ trims the failed set by age (7 days) and count (5,000, oldest first), so a failure is lost if PostgreSQL stays down past 7 days or more than 5,000 failures pile up before it's back, and on Render's free Key Value, if Valkey restarts. Failures pile up slowly in practice: while PostgreSQL is down the watchdog pauses the workers, so jobs wait in the queue instead of failing; only the jobs already running when it went down fail. Those bounds are kept on purpose: with `noeviction`, a failed set allowed to grow without limit would eventually fill Valkey, and a full Valkey refuses new jobs (the webhook answers 503). Pipeline health shows Valkey's memory against its limit and reports *Degraded* past 90%.
- **Storable by construction.** Validation also rejects what PostgreSQL could never store, so it never reaches the retry loop: U+0000 or an unpaired UTF-16 surrogate anywhere in the body (the raw body is `jsonb`), nesting deeper than 64 levels (checked first and without recursion, so a deep body is a 400 rather than a stack overflow; its quarantine row keeps only the top-level fields, cut down before the body is handed to the quarantine queue, since BullMQ serializes it with `JSON.stringify`), a negative `AccountId`, a negative location accuracy or one beyond the `integer` column (checked again after kilometers become meters), and indexed text over 255 characters (`DeviceName`, shipment IDs).
- **Worker watchdog.** Every 5 s the worker process checks PostgreSQL and Valkey; while either is down it pauses its two workers (readings and quarantine), so an outage leaves jobs waiting in their queues instead of spending their retries. The pause is local to the process (`worker.pause(true)`), not a queue-wide flag, which would need the Valkey that may be down.
- **Authentication and rate limiting.** The key is compared as a SHA-256 digest with `crypto.timingSafeEqual`, so neither its content nor its length leaks through timing. Rate limits are stored in Valkey and shared across API instances; the valid key has its own bucket for the webhook and a separate one for the read and replay routes, so job-status polling can't spend the webhook's quota; missing and wrong keys share the caller's IP bucket, so guessing keys can't spread across buckets. When Valkey is unreachable the limiter fails closed with 503. Behind a load balancer, set `TRUST_PROXY` to its hop count or CIDRs, not `true`: `true` takes the left-most `X-Forwarded-For` entry, which the client controls, so a key guesser could rotate it to dodge the IP bucket. On Render it is `3`, measured rather than guessed: requests reach the app through a local proxy (the socket is `127.0.0.1`), Render's internal load balancer and a Cloudflare edge, each adding a hop to whatever `X-Forwarded-For` the client sent. With `1` the API saw the load balancer's two internal addresses as the client, so every caller shared two IP buckets.
- **Valkey durability.** Locally, Valkey runs with AOF `appendfsync everysec`, so a Valkey crash can lose up to about 1 second of already-acknowledged jobs; Tive's redeliveries are deduplicated safely. `maxmemory-policy noeviction` makes a full Valkey refuse writes (503) rather than silently drop queued jobs. **The Render deployment is weaker:** free Render Key Value has no persistence, so a restart loses every job still queued, which on a demo means readings accepted while the service was asleep or busy. A paid Key Value instance with persistence closes that to the local guarantee. In production I'd go further and write an ingestion journal row to PostgreSQL in the webhook (one insert, keyed by the job ID) before answering `202`, with the worker marking it done; a sweeper re-enqueues anything left pending, so a Valkey loss can't lose a reading. That trades the webhook's independence from PostgreSQL for a hard durability guarantee, which cold chain usually wants.
- **Logs.** Structured JSON from Pino with request IDs; the `x-api-key` and `authorization` headers are redacted and payloads are never logged. A database error is logged by its type and SQLSTATE only, never its message: a Drizzle query error's message holds the SQL and its bound parameters, which are payload contents. That holds in the worker, the reconciler and the API's error handler.
- **Stack.** Fastify 5, PostgreSQL 18 (native `uuidv7()`, transactional DDL for migrations) with PostGIS, Drizzle ORM (typed schema with SQL migrations that run without the CLI in production), BullMQ on Valkey 8.1 (the open-source Redis fork, backing both the queues and the shared rate limiter), Ajv against the provided JSON Schemas, and Node 26.

## Deployment

`render.yaml` is a Render Blueprint for the whole system on free plans: the API (Docker), the sender (Docker, from the iot-sender repo), Render Key Value (Valkey-compatible, private network only, `noeviction`) and Render Postgres 18 (PostGIS is available there).

1. In Render, **New → Blueprint** and pick this repository.
2. When prompted, set `API_URL` on `iot-sender` to the API's `https://…onrender.com` URL.
3. Apply. `TIVE_API_KEY` on `iot-api` is generated, and the sender gets the same value as its `API_KEY`. Hand reviewers that key, and the sender's generated `SENDER_PASSWORD` from the `iot-sender` environment tab.

The free web plan has no background workers, so the API runs with `WORKER_IN_PROCESS=true` (the worker keeps its own pool and Valkey connection inside the same process) and `MIGRATE_ON_START=true`. Free services sleep after 15 minutes idle, so the first request after that takes about a minute, and queued jobs wait until the service wakes. Free Key Value keeps nothing across a restart (see [Valkey durability](#design-decisions)), and a free Render Postgres database expires 30 days after it is created. On a paid plan, split the worker into its own service running `node dist/worker.js`, run `node dist/db/migrate.js` as the pre-deploy command, and drop both flags.

Any host that runs a container works the same way: the image's default command is the API, `node dist/worker.js` the worker and `node dist/db/migrate.js` the migration. With a managed PostgreSQL that requires TLS (Neon, Supabase), set `POSTGRES_SSL=true`; with a hosted Redis that requires AUTH, set `VALKEY_PASSWORD` or use a `rediss://` URL.

### Measured on Render

One burst from the deployed sender on 2026-12-26, with the API awake. The sender generates distinct readings and posts them to the API's public URL, 10 requests in flight at a time, and times each request from the sender's server, so the latency includes the trip through Render's and Cloudflare's edge both ways.

| Setup | |
|---|---|
| API | Render free web service (512 MB, 0.1 CPU), worker in the same process with `WORKER_CONCURRENCY=5` |
| Queue and database | Render free Key Value; Render free Postgres 18 |
| Rate limit | 300 requests a minute per key |

| Burst of 50 distinct readings | Result |
|---|---|
| Accepted (202) | 50 of 50 |
| Rate limited (429), other, skipped | 0, 0, 0 |
| Total time | 1,633 ms, about 31 accepted payloads a second |
| Latency min / median / max | 93 / 212 / 731 ms |

So on the smallest Render plan, with a tenth of a CPU, the webhook accepted every payload of the burst, with a median answer of about 0.2 s seen from outside. 50 requests stay under the 300-a-minute limit, so this run shows no 429s; a burst past the limit within a minute would. Not measured here: time to persistence and queue drain under load (pipeline health reports p95 accepted-to-stored, but only per deployment, not for this run), and a cold start, which adds about a minute to the first request.

## Scaling and next steps

- **Throughput.** The API is stateless and scales horizontally (rate limits live in Valkey); workers scale by `WORKER_CONCURRENCY` and by count. Each reading is one transaction of three small inserts, so PostgreSQL write throughput is the ceiling well before the API.
- **Retention.** `readings` grows linearly with devices × reporting rate. The next step is range-partitioning by `timestamp` (monthly), or TimescaleDB, so old partitions can be detached, archived and dropped; `reading_payloads` can be purged sooner, since every value it holds is also in `readings` or reproducible from `tive_payload`.
- **Tenancy.** `account_id` is stored and indexed. Mapping each API key to an account (and checking that a payload's `AccountId` matches its key) would make the inspection endpoints tenant-scoped.
- **Alerting.** Temperature excursions belong downstream of storage: a consumer of committed readings (an outbox table or logical replication) comparing each reading with the shipment's range, skipping readings flagged as sentinels.
- **Observability.** The logs carry request IDs and job IDs, and `GET /api/pipeline` gives a live summary (component health, counts, queue depth, p95 latencies). The next step is exporting those as Prometheus or OpenTelemetry metrics with history, adding quarantine rate by stage and reason, and alerting on a rising quarantine rate, which is the earliest sign that a device or Tive changed format.

## Assumptions

- The provided schemas are committed verbatim in `schemas/` and the samples in `tests/fixtures/`. On top of the Tive schema the API also requires an object body, non-empty string `DeviceId` and `DeviceName`, `EntryTimeEpoch` in milliseconds (≥ 1e12, safe integer), and `Location` with in-range coordinates.
- The PAXAFE schemas are applied unmodified. The only loosening of the Tive schema is a fractional `Battery.Percentage`, accepted and rounded.
- A seconds-valued `EntryTimeEpoch` and numbers sent as strings are rejected with 400 and quarantined, not converted.
- A reading stamped more than 24 hours ahead of the server clock is a device clock fault, rejected with 400 and quarantined. Kept, it would move the device's `last_seen_at` into the future, and no later reading could update the device's details. Replay accepts it once the clock catches up.
- The accuracy categories (`High` ≤ 100 m, `Medium` ≤ 1000 m, `Low` above) are mine; the PAXAFE schema names the values but not the thresholds. They put the example's 23 m Wi-Fi fix in `High`, as its example does.
- The address split is best-effort for "…, locality, ST ZIP, country" and "locality, country" forms. `street` is left `null` as in the PAXAFE example, because Tive's leading parts may be a street, a suite or a site name; `full_address` always carries the original.
- `ProbeTemperature` has no PAXAFE field, so it is stored on the reading rather than replacing `temperature`.
- Only `application/json` is accepted; `application/*+json` variants are refused with 415.
- The provided sample file deliberately contains invalid payloads (out-of-range coordinates, numbers sent as strings, missing `DeviceId`, a seconds-valued epoch); those are rejected with 400 and quarantined, and its sentinel probe readings are stored as `null` with a flag.
- The data is shipment telemetry with no personal, health or payment data.
