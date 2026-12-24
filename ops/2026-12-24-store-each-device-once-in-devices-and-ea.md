# IOT-2 Store each device once in `devices` and each reading in `readings`: functional design

## Scope

Replace `paxafe_sensors` and `paxafe_locations` with `devices`, `readings` (with a generated PostGIS `location`) and `reading_payloads`, in one Drizzle migration that copies existing data and drops the old tables. The worker stores to the new tables. The API gets a database pool and four read-only inspection routes. The sender sends unchecked input, gains a Timestamp field, presets, **Resend last payload**, a job-outcome view and a "Latest stored readings" list.

The plan has no numbered FRs. This is where each plan section is covered:

| Plan section | Design |
|---|---|
| Schema, PostGIS | Data model and migrations; Change: `src/db/schema.ts`, `drizzle.config.ts`, `docker/postgres/Dockerfile`, `docker-compose.yml` |
| Migration | Data model and migrations (copy steps); Test plan: migration |
| Worker | Change: `persist.ts`, `processor.ts`, `tive-to-paxafe.ts` |
| Inspecting results (iot-api) | API contract; Change: `config/env.ts`, `app.ts`, `server.ts`, `routes/inspect.ts`, `queue/job-status.ts`, `db/readings.ts` |
| Worker deduplication note | Change: README; API contract (job outcome) |
| Sender form, Sender result view | Change: sender; UI states |
| Acceptance | Test plan |

Closest existing examples, followed throughout: `src/routes/webhook.ts` (route plugin, `onRequest` hooks for key and rate limit, response schema), `src/queue/enqueue.ts` (Valkey call wrapped in `withTimeout` with `ServiceUnavailableError`), `src/worker/persist.ts` plus `tests/integration/worker/processor.test.ts` (transaction, test-only overrides, real test database), and the sender's `src/send.ts` (`webhookUrl`, never-throwing classified fetch). Neither repository has a CLAUDE.md or AGENTS.md. The conventions below come from the code and from `ops/2026-12-22-initial-build.md`.

## Data model and migrations

Migration `drizzle/0001_devices_readings.sql`, generated with `npm run db:generate -- --name devices_readings` from the new `src/db/schema.ts`. Answer drizzle-kit's rename prompts with "create table", not "rename". Then hand-edit it so the order is: extension, create, copy, check, drop. Commit the updated `drizzle/meta/0001_snapshot.json` and `_journal.json`. Drizzle's `migrate()` already runs every pending migration in one transaction, so a failure anywhere leaves the old tables untouched.

1. `CREATE EXTENSION IF NOT EXISTS postgis;` (hand-added at the top).
2. **`devices`**: `id bigserial PK` (`mode: 'number'`), `uuid uuid NOT NULL DEFAULT uuidv7()`, `imei text NOT NULL`, `name text NOT NULL`, `provider text NOT NULL`, `type text NOT NULL`, `first_seen_at bigint NOT NULL`, `last_seen_at bigint NOT NULL` (both `mode: 'number'`). Constraints `uq_devices_uuid`, `uq_devices_imei`, and `ck_devices_name_length CHECK (char_length(name) <= 255)`.
3. **`readings`**: `id bigserial PK`, `uuid uuid NOT NULL DEFAULT uuidv7()`, `device_id bigint NOT NULL` (`mode: 'number'`) with `fk_readings_device_id` → `devices(id)`, and `timestamp bigint NOT NULL`. Then, all `double precision NULL`: `temperature`, `humidity`, `light_level`, `accelerometer_x`, `accelerometer_y`, `accelerometer_z`, `accelerometer_magnitude`, `latitude`, `longitude`, `location_accuracy`, `battery_level`, `cellular_dbm`. Then `location_accuracy_category`, `location_source` and `full_address` as `text NULL`, and `wifi_access_points integer NULL`. Last, `location geography(Point, 4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography) STORED`. Constraints `uq_readings_uuid`, `uq_readings_device_ts (device_id, timestamp)`, and the GiST index `ix_readings_location`.
4. **`reading_payloads`**: `reading_id bigint PK` (`mode: 'number'`) with `fk_reading_payloads_reading_id` → `readings(id) ON DELETE CASCADE`, `tive_payload jsonb NULL`, `paxafe_sensor jsonb NOT NULL`, `paxafe_location jsonb NOT NULL`.
5. Copy (hand-added):
   - `devices`: one row per distinct `paxafe_sensors.device_imei`. `name` (from `device_id`), `provider` and `type` come from `SELECT DISTINCT ON (device_imei) … FROM paxafe_sensors ORDER BY device_imei, timestamp DESC, id DESC`. `first_seen_at` and `last_seen_at` are `min` and `max(timestamp)` grouped by `device_imei`.
   - `readings`: `FROM paxafe_sensors s LEFT JOIN paxafe_locations l ON l.sensor_id = s.id JOIN devices d ON d.imei = s.device_imei ORDER BY s.id`. It keeps `s.uuid` as the reading's `uuid`, the sensor values from `s` and the location and status values from `l`.
   - `reading_payloads`: one row per migrated reading, joined back on `readings.uuid = s.uuid`, with `tive_payload` NULL. Both JSON documents use the old row's own values, built with `jsonb_build_object` in exactly `toPaxafe()`'s shape:
     - `paxafe_sensor`: `device_id`, `device_imei`, `timestamp`, `provider`, `type`, `temperature`, `humidity`, `light_level` and `accelerometer`. `accelerometer` is `{x, y, z, magnitude}`, or JSON `null` when all four columns are null.
     - `paxafe_location`: the same five identity fields, then `latitude`, `longitude`, `location_accuracy`, `location_accuracy_category`, `location_source`, `address: {full_address}`, `battery_level`, `cellular_dbm` and `wifi_access_points`.
6. Check (hand-added): a `DO` block raises an exception, which aborts the transaction, when `count(*)` of `readings` ≠ `count(*)` of `paxafe_sensors`, or of `reading_payloads` ≠ `readings`.
7. `DROP TABLE paxafe_locations; DROP TABLE paxafe_sensors;`. Their constraints and indexes go with them.

Times stay as today: `timestamp`, `first_seen_at` and `last_seen_at` are epoch milliseconds, which are UTC by definition. They're converted to ISO-8601 UTC only for display, in the sender. Type note: `location_accuracy` and `battery_level` are `double precision`, not integer, against the project lesson that favors integer types. The ticket and plan require fractional values (0.4 m, 87.5 %) to be stored unchanged, which matches the existing widened validators.

**Not revertible.** The migration drops `paxafe_sensors` and `paxafe_locations`. Reverting the code wouldn't bring them back, and the old worker can't write to the new tables.

## Change

### api (`/workspace/iot-api`)

- **`src/db/schema.ts`**: replace both tables with `devices`, `readings` and `readingPayloads`, using the names and constraints above. Every bigint and bigserial uses `mode: 'number'`. `location` is a local `customType` named `geography` (`dataType: () => 'geography(Point, 4326)'`) with `.generatedAlwaysAs(sql\`…\`)`, so Drizzle leaves it out of `$inferInsert`. Use `check('ck_devices_name_length', …)` for the CHECK and `index('ix_readings_location').using('gist', t.location)` for the index. Export `NewDevice`, `NewReading` and `NewReadingPayloads` insert types.
- **`drizzle.config.ts`**: add `extensionsFilters: ['postgis']`.
- **`drizzle/0001_devices_readings.sql` plus meta**: as above.
- **`docker/postgres/Dockerfile`** (new): `FROM postgres:18`, then one `apt-get update && apt-get install -y --no-install-recommends postgresql-18 postgresql-18-postgis-3 postgresql-18-postgis-3-scripts && rm -rf /var/lib/apt/lists/*`. The official image already has PGDG configured, and naming `postgresql-18` upgrades the server in the same step.
- **`docker-compose.yml`**: `postgres` uses `build: ./docker/postgres` instead of `image: postgres:18`, and keeps the `init.sh` mount. The `api` service gets no new `depends_on`, so the API still starts during a database outage.
- **`src/transform/tive-to-paxafe.ts`**: replace `toSensorRow` and `toLocationRow` with `toDeviceAndReading(sensor, location): { device: NewDevice; reading: Omit<NewReading, 'deviceId'> }`. The device takes `imei` from `device_imei`, `name` from `device_id`, plus `provider` and `type`, and sets both `firstSeenAt` and `lastSeenAt` to `timestamp`. The reading gets every column the two old mappers filled. `toPaxafe` doesn't change.
- **`src/worker/persist.ts`**:
  - `PersistInput { device; reading; payloads: { tivePayload: TivePayload; paxafeSensor: PaxafeSensor; paxafeLocation: PaxafeLocation } }`.
  - `PersistOverrides { deviceUuid?; readingUuid? }`, test-only and never read from job data. `locationSensorId` is removed.
  - `PersistResult = { status: 'duplicate' } | { status: 'stored'; device_uuid; reading_uuid }`.
  - In one `db.transaction`:
    1. Upsert the device: `insert(devices).values({ ...device, uuid: overrides.deviceUuid }).onConflictDoUpdate({ target: devices.imei, set })`, with no `where`, then `.returning({ id, uuid })`. In `set`, `name`, `provider`, `type` and `last_seen_at` are each `CASE WHEN excluded.last_seen_at > devices.last_seen_at THEN excluded.<col> ELSE devices.<col> END`, and `first_seen_at` is `LEAST(devices.first_seen_at, excluded.first_seen_at)`.
    2. Insert the reading with `onConflictDoNothing({ target: [readings.deviceId, readings.timestamp] })`. Zero rows returns `duplicate` with no payloads row.
    3. Insert `reading_payloads`.
    4. Return `stored`.
- **`src/worker/processor.ts`**:
  - `DUPLICATE_CONSTRAINTS = {'uq_readings_device_ts'}`.
  - `UNRECOVERABLE_CONSTRAINTS = {'uq_devices_uuid', 'uq_readings_uuid'}`.
  - After validation, it calls `persistReading(db, { ...toDeviceAndReading(dto.sensor, dto.location), payloads: { tivePayload: job.data, paxafeSensor: dto.sensor, paxafeLocation: dto.location } }, persistOverrides)`.
  - Logging keeps only `job_id`, `device_imei` and `timestamp`, never the JSON. A duplicate stays at info level.
- **`src/config/env.ts`**: `loadApiConfig` adds `...postgresShape` and `DATABASE_POOL_MAX: integer(1)`. A missing one makes `loadApiConfig` throw, so the API fails at startup, as the worker does. Both already exist in `.env.example`, compose's `env_file` and the sandbox, and the worker already uses them, so `.env.example` doesn't change.
- **`src/app.ts`**:
  - `AppDeps` gains `db?: Db`.
  - `buildApp` creates `createDb(config, app.log)` when none is injected, adds `db` to `AppClients`, and in `onClose` ends the pool only if it created it.
  - The two `decorateRequest` calls move here from `webhookRoutes`, so both route plugins share them.
  - It registers `inspectRoutes` with `{ apiKey, queue, db, valkeyTimeoutMs: VALKEY_COMMAND_TIMEOUT_MS }`.
  - `src/server.ts` doesn't change: `app.close()` already runs `onClose`.
- **`src/routes/webhook.ts`**: remove the two `decorateRequest` calls. Nothing else changes.
- **`src/routes/inspect.ts`** (new): `inspectRoutes`, with four `GET` routes whose `onRequest` is `[createMarkApiKey(apiKey), webhookRateLimitHook(fastify), requireApiKey]`, like the webhook's minus the content-type check. Each route has `params` or `querystring` and `response` schemas, using Fastify's default validator, so bad input reaches `errorHandler` as 400 `validation_failed`, and only the listed fields are serialized. Contract under API contract.
  - Fastify's default Ajv has no `ajv-formats`, so `format: 'uuid'` would be ignored and a bad value would reach PostgreSQL as a 500. Every path parameter uses an explicit `pattern`: `job_id` `^tive-[0-9a-f]{64}$`, `imei` `^[0-9]{15}$`, and `uuid` `^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`. `limit` is `type: 'integer'`, `minimum: 1`, `maximum: 100`, `default: 20`.
  - Response schemas are compiled by fast-json-stringify, which turns a free-form object into `{}` and a `null` scalar into `0` or `''` unless the schema says otherwise. So `payloads.tive_payload` (`type: ['object', 'null']`), `payloads.paxafe_sensor` and `payloads.paxafe_location` set `additionalProperties: true`. `location` is `['object', 'null']` with `additionalProperties: true`. Every nullable column is declared nullable: `['number', 'null']` for the double precision columns, `['integer', 'null']` for `wifi_access_points`, and `['string', 'null']` for the text columns and for the job's `outcome`, `device_uuid`, `reading_uuid` and `failure_reason`.
- **`src/queue/job-status.ts`** (new): `getJobStatus(queue, jobId, timeoutMs)`, which runs inside `withTimeout`. A timeout or `isValkeyUnavailable` becomes `ServiceUnavailableError`, as in `enqueue.ts`. It reads the state first, so the job hash is never older than the state (BullMQ's `moveToFinished` writes both atomically):
  1. `queue.getJobState(jobId)`. `'unknown'` returns `null`, like a job that isn't found, and the route answers 404 `not_found`.
  2. For a non-terminal state it returns the mapped `waiting` or `active` status with `outcome: null`, without fetching the job hash.
  3. Only for `completed` or `failed` it calls `queue.getJob(jobId)`, and returns `null` when that is `undefined` (evicted in between).

  `mapJobStatus(job, state)` is a pure function, unit-tested:
  - `delayed`, `prioritized` and `waiting-children` all report as `waiting`.
  - A `returnvalue` that is `null` or not an object, or a missing `failedReason`, never throws: a completed job maps to `outcome: null`, and a failed one to `persist_failed`.
  - A completed job's `returnvalue` becomes `stored` with the UUIDs, or `duplicate`. A return value from before the deploy (`sensor_uuid`, `location_uuid`) maps `sensor_uuid` to `reading_uuid`, since the migration kept that UUID, and `device_uuid` to `null`.
  - A failed job's `failedReason` is passed through only if it matches `^(paxafe_transform_failed|paxafe_validation_failed|persist_conflict:[a-z_]+)$`. Anything else becomes `persist_failed`, because a retried database error's message embeds bound parameters.
- **`src/db/readings.ts`** (new): `findReadings(db, { limit })`, `findReadingByUuid(db, uuid)`, `findDeviceByImei(db, imei)` and `findDeviceReadings(db, deviceId, limit)`. Each is one Drizzle select of `readings` `JOIN devices` `LEFT JOIN reading_payloads`, with `location` selected as ``sql`ST_AsGeoJSON(${readings.location})::jsonb` ``, mapped to the response shape. Drizzle binds every value as a parameter (ASVS V5.3.4). A classifier inspects both a `DrizzleQueryError`'s `cause` and an unwrapped error, and maps these to `ServiceUnavailableError`: a socket code from `lib/errors.ts`; a PostgreSQL SQLSTATE starting with `08` or equal to `57P01`, `57P02`, `57P03` or `53300`; and the pg or pg-pool messages `timeout exceeded when trying to connect`, `Connection terminated unexpectedly`, `Connection terminated due to connection timeout` and `Cannot use a pool after calling end on the pool`. Other errors are rethrown unchanged.
- **README**:
  - Data model: the three tables, the generated `location` and its GiST index, idempotency on `(device_id, timestamp)`, and device details updating only from a newer reading.
  - Migrations: production needs the PostGIS extension available (RDS and most hosted PostgreSQL offer it), and the migration role must be allowed to create it (superuser, or `rds_superuser` on RDS). An existing local volume needs `docker compose build postgres` before it's started again.
  - API: the four endpoints with `curl` examples, using `-H "x-api-key: $TIVE_API_KEY"`.
  - Design decisions:
    - Completed jobs are kept for 24 hours or until the newest 1000, whichever removes them first.
    - A redelivery while the job is kept returns the same `job_id` and stores nothing.
    - After that, the worker stores the redelivery as `duplicate`.
    - A redelivery of a failed job is retried.
    - Collisions are now on `uuid` only.
- **`ops/2026-12-22-initial-build.md`**: its Data model section describes `devices`, `readings` and `reading_payloads`, pointing to this design.

### sender (`/workspace/iot-sender`)

- **`src/mock-tive.ts`**:
  - `FIELDS` adds `timestampMs` (default `''`).
  - New hidden inputs, which aren't in `FIELDS`: `preset`, `lastBody` and `seenJobs`.
  - `parseForm` returns `FormValues` only, with no errors and no trimming. `deviceId` and `deviceName` are sent as typed. Each numeric field, latitude, longitude and `timestampMs` included, is `null` when blank after trim, a number when `Number(text.trim())` is finite, and the typed string otherwise.
  - `buildTivePayload(values, now, overrides?)`:
    - `EntryTimeEpoch` is the timestamp value, or `now` when it's null.
    - `EntryTimeUtc` comes from the timestamp when it's a number and `new Date(n)` is valid, and from `now` otherwise.
    - `Fahrenheit` is computed only when Celsius is a number, otherwise `null`.
    - `Humidity` and `Battery` keep today's null-when-blank shape, and a string value goes into `Percentage`.
    - `overrides` (`Light`, `Accelerometer`, `Location.Accuracy`) are merged over the fixed example values.
  - `getPreset(name: unknown)` returns the preset only when `typeof name === 'string' && Object.hasOwn(PRESETS, name)`, and `undefined` otherwise. A name such as `constructor` or `toString`, or a repeated parameter (an array), is an unknown preset. Both routes use it, never `PRESETS[name]`.
  - `PRESETS` lists the five presets:

    | name | label | form values | payload overrides | expects |
    |---|---|---|---|---|
    | `valid-cold-chain` | Valid cold chain | `FORM_DEFAULTS` (the schema example) | none | `stored` |
    | `zero-readings` | Zero readings | Celsius `0`, humidity `0` | `Light: { Lux: 0 }` | `stored`, zeros kept, not null |
    | `fractional-accuracy-battery` | Fractional accuracy and battery | battery `87.5` | `Location.Accuracy: { Meters: 0.4, Kilometers: 0.0004, Miles: 0.000249 }` | `stored`, 0.4 and 87.5 unchanged |
    | `seconds-timestamp` | Seconds timestamp | Timestamp `1766491200` | none | `rejected · 400` |
    | `invalid-coordinates` | Invalid coordinates | latitude `95` | none | `rejected · 400` |

    Every preset leaves the timestamp blank unless the table sets it, so each send is a new reading.
- **`src/send.ts`**:
  - `apiUrl(base, path)` generalizes `webhookUrl` (same trailing-slash join, so a path prefix is kept), and `webhookUrl` calls it.
  - `sendPayload(body: string, config)` posts the given string unchanged. The caller stringifies it, so Send and Resend share one path.
- **`src/inspect.ts`** (new):
  - `getJob(jobId)`, `getReading(uuid)` and `listReadings(limit)`, built on `apiUrl`, with the `x-api-key` header, `redirect: 'error'` and `AbortSignal.timeout(REQUEST_TIMEOUT_MS)`. They never throw: each returns `{ ok: true, data } | { ok: false, detail }`, where `detail` is a 429's `rate_limited` with its Retry-After value, or the status and error otherwise.
  - Before a job ID or reading UUID goes into a URL it must match `^tive-[0-9a-f]{64}$` or the UUID pattern, so the API's answer can't steer the path.
  - `waitForJob(jobId, deps)` polls every 300 ms until `completed` or `failed`, or until 3 s have passed, through an injectable `sleep` and `now`.
- **`src/app.ts`**: `AppDeps` adds an `inspect` client and `sleep`.
  - `GET /`: renders the form from `getPreset(query.preset)`, falling back to `FORM_DEFAULTS` for an unknown or missing preset, plus `listReadings(10)`.
  - `POST /send`:
    1. Builds the payload, applying the overrides of `getPreset(body.preset)` (none when unknown), and sets `body = JSON.stringify(payload)`, compact, so there are no newlines a form round trip could rewrite.
    2. Calls `sendPayload(body)`.
    3. On `accepted`: it always runs `waitForJob`, whether or not the `job_id` is in `seenJobs`. When the job completes and the `job_id` was in `seenJobs`, it shows the repeat message and nothing else. A seen job that is `waiting`, `active` or `failed` shows the job's own state (a redelivered failed job is retried, so it can still store). Otherwise, for `stored` it also calls `getReading` for the PAXAFE JSON.
    4. Appends the `job_id` to `seenJobs` only when its job completed (`stored` or `duplicate`), keeping the last 20 well-formed IDs and dropping any others. A job that is queued, failed or unknown is never added, so "seen" always means a first write already happened.
    5. Renders with `lastBody = body` and the latest readings.
  - `POST /resend`: sends the hidden `lastBody` string as-is, then handles the result like `/send`. A missing or blank `lastBody` renders 400 with "Nothing to resend" and sends nothing. The pretty-printed "Payload sent" wraps `JSON.parse` in a `try`/`catch` and shows the raw string unchanged when it isn't valid JSON, so a tampered `lastBody` still gets the API's 400 and never a sender 500.
  - The 16 KB body limit stays. The compact payload, URL-encoded, plus 20 job IDs is under 6 KB.
- **`src/views.ts`**:
  - Remove `errors`, `.invalid`, `.field-error` and `.form-errors`.
  - Add the presets list, the Timestamp input, the hidden fields, a **Resend last payload** button (`formaction="/resend"`, shown when `lastBody` is set), the job-outcome block and the "Latest stored readings" section.
  - Every API value is escaped with `escapeHtml`, and JSON goes in `<pre>`. No script. The CSP doesn't change.
  - Change the hint to "Leave a number blank to send null. Leave Timestamp blank to use the time of Send. Nothing is checked here: the API validates."
- **README**: the form sends what's entered, unchecked; the presets and what each expects; Resend; the result view; and the API inspection endpoints with `curl`.

## API contract

All four routes are read-only and use the webhook's key and rate-limit hooks, in the same order. A missing or wrong key gets 401 `{ "error": "unauthorized" }`, and they share the webhook's 429 and 503 behavior. A malformed parameter gets 400 `{ "error": "validation_failed", "message": "…" }`, and an unknown one gets 404 `{ "error": "not_found" }`. A job that disappears while it is being read also gets 404. Internal `id`s are never returned.

| Route | Validation | 200 body |
|---|---|---|
| `GET /api/jobs/:job_id` | `job_id` matches `^tive-[0-9a-f]{64}$` | `{ "job_id", "state": "waiting"\|"active"\|"completed"\|"failed", "outcome": "stored"\|"duplicate"\|"failed"\|null, "device_uuid"?, "reading_uuid"?, "failure_reason"? }` |
| `GET /api/readings?limit=N` | `limit` is an integer from 1 to 100, default 20 | `{ "readings": [Reading] }`, the most recently stored first (`readings.id DESC`) |
| `GET /api/readings/:uuid` | `uuid` matches the case-insensitive UUID pattern above | `Reading` |
| `GET /api/devices/:imei/readings?limit=N` | `imei` matches `^[0-9]{15}$` (the Tive `DeviceId` pattern); `limit` as above | `{ "readings": [Reading] }`, newest `timestamp` first. 404 when no device has that IMEI |

`Reading`:
- `uuid`, `timestamp`, and every value column under its own snake_case name (`temperature` … `wifi_access_points`);
- `location`: a GeoJSON `{ "type": "Point", "coordinates": [lon, lat] }`, or `null`;
- `device`: `{ uuid, imei, name, provider, type, first_seen_at, last_seen_at }`;
- `payloads`: `{ tive_payload, paxafe_sensor, paxafe_location }`, with `tive_payload` `null` for migrated readings.

A 503 means Valkey (jobs) or PostgreSQL (readings) can't be reached. Any other error is the existing 500 `internal_error`, with no SQL or driver detail.

## UI states

All screens are the sender's page: one column, at most 640 px wide. The **form error** state from IOT-1 is removed, since nothing is checked. The rejected, rate-limited and failed panels stay as they are, and now appear for API 400s, for example `rejected · 400` with `validation_failed: /Location/Latitude must be <= 90`.

**Initial (`GET /`, or a preset)**: presets at the top, the new Timestamp field, and the latest readings below. With a preset, a line under the list names it and what it expects.

```html wireframe
<div class="max-w-xl p-6 bg-white text-gray-800 font-sans border border-gray-300">
  <h1 class="text-xl font-semibold">Mock Tive sender</h1>
  <p class="text-sm text-gray-600 mt-1">Sends one Tive reading to http://localhost:3000/api/webhook/tive. Nothing is checked here: the API validates.</p>
  <div class="mt-3 text-sm">
    <div class="font-semibold">Presets</div>
    <ul class="list-disc pl-5">
      <li><span class="underline">Valid cold chain</span> · expects stored</li>
      <li><span class="underline">Zero readings</span> · expects stored, zeros kept</li>
      <li><span class="underline">Fractional accuracy and battery</span> · expects stored, 0.4 and 87.5 kept</li>
      <li><span class="underline">Seconds timestamp</span> · expects rejected · 400</li>
      <li><span class="underline">Invalid coordinates</span> · expects rejected · 400</li>
    </ul>
    <p class="text-xs text-gray-600 mt-1">Preset: Invalid coordinates. Expects rejected · 400. Press Send to try it.</p>
  </div>
  <div class="mt-4 grid grid-cols-2 gap-3">
    <label class="text-sm">Device ID (IMEI)<input class="block w-full border border-gray-400 rounded px-2 py-1" value="863257063350583"></label>
    <label class="text-sm">Device name<input class="block w-full border border-gray-400 rounded px-2 py-1" value="A571992"></label>
    <label class="text-sm">Temperature (°C)<input class="block w-full border border-gray-400 rounded px-2 py-1" value="5.0"></label>
    <label class="text-sm">Humidity (%)<input class="block w-full border border-gray-400 rounded px-2 py-1" value="38.7"></label>
    <label class="text-sm">Battery (%)<input class="block w-full border border-gray-400 rounded px-2 py-1" value="65"></label>
    <label class="text-sm">Timestamp (ms)<input class="block w-full border border-gray-400 rounded px-2 py-1" value=""></label>
    <label class="text-sm">Latitude<input class="block w-full border border-gray-400 rounded px-2 py-1" value="95"></label>
    <label class="text-sm">Longitude<input class="block w-full border border-gray-400 rounded px-2 py-1" value="-73.879285"></label>
    <p class="col-span-2 text-xs text-gray-500">Leave a number blank to send null. Leave Timestamp blank to use the time of Send.</p>
    <div class="col-span-2 flex items-center gap-4">
      <button class="bg-gray-700 text-white rounded px-4 py-2">Send</button>
      <span class="text-sm underline">Reset to defaults</span>
    </div>
  </div>
  <div class="mt-6 text-sm font-semibold">Latest stored readings</div>
  <div class="mt-1 text-sm border-t border-gray-300 py-1">▸ A571992 (863257063350583) · 2026-12-24T09:00:00Z · 5 °C · 40.810562, -73.879285</div>
  <div class="text-sm border-t border-gray-300 py-1">▸ A571992 (863257063350583) · 2026-12-24T08:58:12Z · 0 °C · 40.810562, -73.879285</div>
</div>
```

**Stored**: after a 202 and a completed job. The PAXAFE JSON comes from `GET /api/readings/:uuid`. **Resend last payload** appears next to Send after any send.

```html wireframe
<div class="max-w-xl p-6 bg-white text-gray-800 font-sans border border-gray-300">
  <div class="text-sm text-gray-500">[presets and form as above, with the submitted values]</div>
  <div class="mt-2 flex items-center gap-4">
    <button class="bg-gray-700 text-white rounded px-4 py-2">Send</button>
    <button class="border border-gray-500 text-gray-800 rounded px-4 py-2">Resend last payload</button>
    <span class="text-sm underline">Reset to defaults</span>
  </div>
  <div class="mt-4 border border-gray-500 bg-gray-100 rounded p-3">
    <div class="font-semibold">accepted · 202 · 84 ms</div>
    <div class="text-sm">Job ID: tive-3f9a0c…c21e</div>
    <div class="text-sm">stored · reading 019b4f2e-…-7c1a · device 019b4f2e-…-02d4</div>
  </div>
  <div class="mt-3 text-sm font-semibold">▾ PAXAFE sensor</div>
  <pre class="text-xs bg-gray-100 border border-gray-300 p-2">{ "device_id": "A571992", "temperature": 5, … }</pre>
  <div class="mt-3 text-sm font-semibold">▾ PAXAFE location</div>
  <pre class="text-xs bg-gray-100 border border-gray-300 p-2">{ "latitude": 40.810562, "longitude": -73.879285, … }</pre>
  <div class="mt-3 text-sm font-semibold">▸ Payload sent</div>
</div>
```

**Duplicate**: the first line appears when the `job_id` was already seen on this page (its job had completed) and the job is completed again, after a Resend or a send with the same timestamp and IMEI. The second appears when the worker reports `duplicate`, after the job was no longer kept.

```html wireframe
<div class="max-w-xl p-6 bg-white text-gray-800 font-sans border border-gray-300 space-y-3">
  <div class="border border-gray-500 bg-gray-100 rounded p-3">
    <div class="font-semibold">accepted · 202 · 9 ms</div>
    <div class="text-sm">Job ID: tive-3f9a0c…c21e</div>
    <div class="text-sm">Duplicate: same job as the previous send, nothing new stored</div>
  </div>
  <div class="border border-gray-500 bg-gray-100 rounded p-3">
    <div class="font-semibold">accepted · 202 · 11 ms</div>
    <div class="text-sm">Job ID: tive-3f9a0c…c21e</div>
    <div class="text-sm">duplicate · this reading was already stored, nothing new stored</div>
  </div>
</div>
```

**Still queued, job failed, or result unavailable**: the webhook outcome is always shown. The second line varies.

```html wireframe
<div class="max-w-xl p-6 bg-white text-gray-800 font-sans border border-gray-300 space-y-3">
  <div class="border border-gray-500 bg-gray-100 rounded p-3">
    <div class="font-semibold">accepted · 202 · 80 ms</div>
    <div class="text-sm">Still queued after 3 s (waiting). Reload or check GET /api/jobs/tive-3f9a0c…c21e.</div>
  </div>
  <div class="border border-gray-500 bg-gray-100 rounded p-3">
    <div class="font-semibold">accepted · 202 · 80 ms</div>
    <div class="text-sm">Job failed: paxafe_validation_failed</div>
  </div>
  <div class="border border-gray-500 bg-gray-100 rounded p-3">
    <div class="font-semibold">accepted · 202 · 80 ms</div>
    <div class="text-sm">Result unavailable: rate_limited, Retry-After: 30</div>
  </div>
</div>
```

**Latest stored readings: expanded, empty, unavailable.**

```html wireframe
<div class="max-w-xl p-6 bg-white text-gray-800 font-sans border border-gray-300">
  <div class="text-sm font-semibold">Latest stored readings</div>
  <div class="mt-1 text-sm border-t border-gray-300 py-1">▾ A571992 (863257063350583) · 2026-12-24T09:00:00Z · 5 °C · 40.810562, -73.879285</div>
  <pre class="text-xs bg-gray-100 border border-gray-300 p-2">PAXAFE sensor { … }
PAXAFE location { … }</pre>
  <div class="mt-4 text-sm font-semibold">Latest stored readings</div>
  <p class="text-sm text-gray-600">No readings stored yet.</p>
  <div class="mt-4 text-sm font-semibold">Latest stored readings</div>
  <p class="text-sm text-gray-600">Readings unavailable: 503 service_unavailable</p>
</div>
```

Colors: the panels keep the existing `PANEL_COLORS` (accepted green, rejected red, rate-limited amber, failed gray). The **Resend last payload** button is an outlined variant of the existing button (`#1d4ed8` border and text on white). Rows are `<details>`/`<summary>`, so they need no script. Missing values render as `–`, and a null location as `no fix`.

## Permissions

- The inspection routes need the shared `TIVE_API_KEY`, checked with the same constant-time digest comparison. They spend the same per-key or per-IP rate-limit bucket as the webhook, so a missing or wrong key is still bucketed by IP (ASVS V4.1, V2.2.1; OWASP API2 and API4:2023). They're read-only and allow only `GET`.
- Response schemas list each serialized field, and internal ids aren't returned (API3:2023). `limit` is capped at 100 (API4:2023). Path parameters are pattern-checked before any query runs, and queries are parameterized (ASVS V5.1.3, V5.3.4). Errors reveal no SQL or stack (ASVS V7.4.1). A failed job's reason is whitelisted, so payload content never leaks through `failedReason`.
- The sender calls the API server-side with its key, which never reaches the browser. The API's IDs are pattern-checked before they go into a URL, `redirect: 'error'` is kept, and every value is HTML-escaped (ASVS V5.3.3). `seenJobs` and `lastBody` come from the client and are untrusted. `seenJobs` is only compared, after a format check. `lastBody` is only posted to the fixed webhook URL, and the API validates it, which is no more than the public form already allows (IOT-1 U-1).
- Logging: no reading, JSON document or response body is logged. The existing Pino redaction of `x-api-key` and `authorization` covers the new routes.

## Release order and compatibility

1. **api**: ships first. Deploy order: stop the old worker, run `migrate`, start the new API and worker. Compose already runs `migrate` before `worker`. The old API never touches PostgreSQL, so it keeps accepting webhooks throughout, and jobs wait in Valkey. If an old worker is still running after `migrate`, its inserts fail on the missing tables and are retried with backoff. A job that runs out of attempts ends `failed`, and Tive's redelivery requeues it (`enqueueOrRetry`). The new API reads completed jobs from before the deploy (the legacy return value mapping in `job-status.ts`). The database image change only matters for local and compose runs. The sandbox already has PostGIS.
2. **sender**: ships after the api. Released first, its inspection calls get 404 and the page shows "Result unavailable" while sending still works. A tab left open on the old sender posts without the hidden fields, which the new server treats as blank: the submission is still sent, it just has no preset or Resend. A tab open across the API deploy sees no difference, since the API has no page.

**Not revertible**: `paxafe_sensors` and `paxafe_locations` are dropped. Rolling back means restoring a database backup taken just before `migrate`.

## Test plan

**api migration** (`tests/integration/migration.test.ts`, test DB; `fileParallelism: false` already holds):
- A helper resets the test DB (`DROP EXTENSION IF EXISTS postgis CASCADE`, then drop and recreate `public`, then drop `drizzle`) and applies only `0000_init` from a temporary folder holding that file and a one-entry journal. Each test ends by applying all migrations, so later files see the normal schema.
- Empty database, with `postgis` dropped first: `0001` applies, the extension exists, and all three tables are empty.
- Populated database: seed `0000` with two IMEIs and these cases:
  - three readings for one IMEI with different names and distinct timestamps, inserted out of chronological order (the newest `timestamp` has the lowest `id`), so that `timestamp DESC` selection is tested. The old and new unique keys forbid two rows with the same IMEI and `timestamp`;
  - nulls, zeros, 0.4 accuracy and 87.5 battery;
  - accelerometer values all null on one row and partly null on another.

  Then `0001` gives:
  - `readings` count = old `paxafe_sensors` count, and `reading_payloads` count = `readings` count;
  - each reading's `uuid` equals its sensor row's, it's linked to the device with its IMEI, and every column equals the old value (nulls null, zeros 0, fractions kept);
  - device `name`, `provider` and `type` come from the row with the newest `timestamp`, not the highest `id`, and `first_seen_at` and `last_seen_at` are the min and max;
  - `tive_payload` is null;
  - `paxafe_sensor` and `paxafe_location` deep-equal `toPaxafe` output rebuilt from the same values, and pass `validateSensor` and `validateLocation`;
  - the old tables are gone.

  The `id DESC` tie-break can't occur in either schema, so it's tested on the migration's `DISTINCT ON … ORDER BY device_imei, timestamp DESC, id DESC` query alone, run against a temporary table without the unique constraint.

**api worker** (`tests/integration/worker/processor.test.ts`, rewritten; `beforeEach` runs `TRUNCATE reading_payloads, readings, devices RESTART IDENTITY`; a `rowsFor(imei)` helper reads the device, its readings and their payloads):
- A full payload creates one device and one reading with every value in its column, and the result is `{ stored, device_uuid, reading_uuid }` with v7 UUIDs. The payloads row's `tive_payload` equals the job data, and `paxafe_sensor` and `paxafe_location` equal `toPaxafe` output and pass both validators.
- A second timestamp from the same IMEI reuses the device. Two concurrent first payloads from a new IMEI (`Promise.all`) give one device and two readings.
- Out of order: newer, then older with a different name. The device keeps the newer `name` and `last_seen_at`, `first_seen_at` drops to the older timestamp, and the result still carries `device_uuid`.
- Duplicate with different values: `duplicate`, one reading with the first values, one payloads row, unchanged device details, and an info log `duplicate reading skipped`.
- Null, zero and fraction values, the largest Wi-Fi count, and the NUL-text and long-name refusals carry over, against the new tables. A direct insert of a 256-character `devices.name` fails on `ck_devices_name_length`.
- Collisions: `deviceUuid` set to an existing device's UUID, on a new IMEI, gives unrecoverable `persist_conflict:uq_devices_uuid`. `readingUuid` gives `uq_readings_uuid` with no device row left. `readingUuid: 'not-a-uuid'` is retried (not `UnrecoverableError`), and no rows remain.
- A payloads failure rolls back: a Tive body whose `EntityName` holds `\u0000` passes both validations, but jsonb refuses it. The error is not `UnrecoverableError`, and no device, reading or payloads row exists.
- PostGIS: `ST_AsGeoJSON(location)` gives `[longitude, latitude]`. With three readings around a point, `ST_DWithin(location, ST_MakePoint(lon, lat)::geography, 1000)` returns exactly the two inside.

**api inspection** (`tests/integration/inspect.test.ts`, `buildTestApp` with `db` pointed at the test DB via `testDbEnv`; seeded through the processor):
- Each route returns 401 with no key and with a wrong key. Over `RATE_LIMIT_MAX` it returns 429 with `Retry-After`.
- Jobs: an enqueued job gives `waiting`. Other states come from a short-lived BullMQ `Worker` with a stubbed processor, never from `moveToCompleted` or `moveToFailed` on a waiting job, which BullMQ rejects or retries. A stored return value gives `completed`, `stored` and the UUIDs. A duplicate return value gives `duplicate`, and a legacy return value gives `reading_uuid` = `sensor_uuid`. A processor that throws `UnrecoverableError('paxafe_validation_failed')` gives `failed` with that reason. A processor that throws a plain Drizzle-style error on a job enqueued with `attempts: 1` gives `failed` with `persist_failed`. A removed job gives 404. An unknown well-formed ID is 404 `not_found`, and `tive-xyz` is 400.
- Redelivery: posting the same payload twice to the webhook returns the same `job_id`. After the processor runs once, `GET /api/readings` shows one reading. Removing the job and redelivering, then processing, gives `duplicate`, and there's still one reading.
- `GET /api/readings/:uuid` returns the device, the columns, a GeoJSON Point and the three documents. Unknown is 404, and `not-a-uuid` is 400.
- `limit`: no `limit` returns 20 of 25 seeded, most recently stored first. `100` is accepted, and `0`, `101`, `1.5` and `abc` are 400.
- `GET /api/devices/:imei/readings` lists that device only, newest timestamp first. An unknown IMEI is 404, and `12ab` is 400.
- A stopped pool (`pool.end()` on an injected Db) gives 503 `service_unavailable`. The classifier is also unit-tested on each listed message and SQLSTATE, bare and wrapped in a `DrizzleQueryError`, and on a `TypeError`, which is rethrown.
- The request log for a `GET /api/readings` with a key shows `x-api-key` redacted.

**api unit**:
- `processor.test.ts`: classification for `uq_readings_device_ts`, `uq_devices_uuid`, `uq_readings_uuid`, the old names (now `retry`) and wrapped `cause`.
- `tive-to-paxafe.test.ts`: `toDeviceAndReading` mapping.
- `job-status.test.ts`: the `mapJobStatus` state, outcome and reason whitelist, and `'unknown'` giving `null`. `getJobStatus` with a stubbed queue: a non-terminal state never calls `getJob`; `completed` with `getJob` returning `undefined` gives `null`; a `null` `returnvalue` and a missing `failedReason` don't throw.
- `env.test.ts`: `loadApiConfig` fails without each `POSTGRES_*` and `DATABASE_POOL_MAX`.

**sender** (vitest, injected `sendPayload`, `inspect`, `sleep` and `now`):
- `mock-tive.test.ts`:
  - blank device ID and name are sent as `""`, and padded text keeps its spaces;
  - latitude `abc` → `"abc"`, `95` → `95`, blank → `null`;
  - Celsius `abc` gives `Fahrenheit: null`, and `0` gives `32`;
  - Timestamp `1766491200000` sets `EntryTimeEpoch` and `EntryTimeUtc`, `abc` is sent as `"abc"` with `EntryTimeUtc` from `now`, and blank uses `now`;
  - each preset's overrides land in the payload.
- `app.test.ts`:
  - every submit is sent (no 400 page);
  - `GET /?preset=<name>` fills each preset's values and shows its expectation, and an unknown preset shows the defaults;
  - a stored job shows `stored` and both JSON blocks;
  - a `job_id` already in `seenJobs` is still polled, and shows "Duplicate: same job as the previous send, nothing new stored" only when its job is completed. A seen job reporting `waiting` or `failed` shows that state instead. A `job_id` is added to `seenJobs` only after a `stored` or `duplicate` outcome, not after `failed` or "still queued";
  - `GET /?preset=constructor`, `?preset=toString` and `?preset=a&preset=b` show the default form, and a `POST /send` with `preset=toString` sends with no overrides (neither is a 500);
  - `/resend` passes `lastBody` byte for byte to `sendPayload`, a blank `lastBody` is 400 and sends nothing, and a non-JSON `lastBody` is still sent and rendered raw, not a 500;
  - polling stops at about 3 s with "Still queued";
  - an inspection 401, 429 or timeout still shows the webhook result plus "Result unavailable";
  - latest readings shows rows, "No readings stored yet.", or the unavailable line;
  - the key never appears in the HTML;
  - an API value containing `<script>` is escaped.
- `send.test.ts` and `inspect.test.ts` (`fake-servers`-style local HTTP server): `apiUrl` keeps a base path prefix and a trailing slash, the header carries the key, redirects are refused, a malformed `job_id` is never fetched, a 429 gives `rate_limited` with Retry-After, and `sendPayload` posts the exact string.

## Assumptions

- A1: The migration's integration tests reset `POSTGRES_TEST_DB` itself rather than creating scratch databases. The test role then needs no `CREATEDB`, only the extension-create right the migration needs anyway.
- A2: `readings` copies the old data with `LEFT JOIN paxafe_locations`, so a sensor row without a location row (impossible through the app, possible through manual edits) still becomes a reading, with null location fields. It's copied in `paxafe_sensors.id` order, so "most recently stored" keeps its meaning.
- A3: For migrated rows, `accelerometer` is rebuilt as `null` when all four columns are null. The old tables can't tell that apart from an `Accelerometer` object holding four nulls, and both pass the schema.
- A4: `GET /api/readings` orders by `readings.id DESC` (most recently stored), so a reading sent with an old Timestamp still appears in the sender's latest 10. `GET /api/devices/:imei/readings` orders by `timestamp DESC`, the device's time series, served by `uq_readings_device_ts`.
- A5: The job-status `state` folds BullMQ's `delayed`, `prioritized` and `waiting-children` into `waiting`, keeping the ticket's four states. A job that is retrying after a failed attempt reports `waiting`.
- A6: A failed job's reason is limited to the worker's own codes. Anything else reports `persist_failed`, because BullMQ's stored message for a database error embeds bound parameters.
- A7: `/ready` stays Valkey-only. This settles the plan's open question with its default, and the README's reason still holds: the API keeps buffering during a database outage. The inspection routes answer 503 when PostgreSQL is unreachable.
- A8: The API's pool uses the existing `DATABASE_POOL_MAX`, now required by `loadApiConfig`. No new variable is introduced.
- A9: The Sifur sandbox doesn't run `migrate` (`.sifur.json` runs `npm start` only, and the plan keeps it unchanged). There, the readings routes answer 500 until the database is migrated, and the sender shows "Readings unavailable".
- A10: "Seen in this page" means a hidden `seenJobs` field that the page carries from submit to submit, holding the last 20 job IDs whose job completed. Reloading `/` clears it.
- A11: The resend body is carried as compact JSON, exactly the bytes first posted. Compact JSON has no raw newlines, so the browser's form newline normalization can't alter it. "Payload sent" still shows it pretty-printed.
- A12: A preset's payload overrides are carried in a hidden `preset` field, so they still apply when the reviewer edits visible fields before Send. **Reset to defaults** clears it.
- A13: Each `waitForJob` request uses `REQUEST_TIMEOUT_MS`, and polling stops at the first request that starts after 3 s. A failed inspection call ends polling at once.
- From the plan: a blank latitude or longitude is sent as `null`. A non-numeric Timestamp is sent as typed, with `EntryTimeUtc` from the time of Send. An invalid `limit` is 400, not clamped. Sender polling shares the webhook's rate-limit bucket. The migration role can create PostGIS.

## Open questions

None.

## Open risks

- **A NUL character in an unchecked Tive text field** (for example `EntityName: "a\u0000b"`) passes the webhook and both PAXAFE validations, but jsonb refuses it. Per the plan, that error is retried, so the job ends `failed` after `JOB_ATTEMPTS` and the reading isn't stored. Before this change it was stored. Mitigation: the failure shows up as a failed job (`persist_failed`) in `GET /api/jobs/:job_id` and in Bull Board, and the webhook's validation is out of scope here.
- **The migration role can't create PostGIS** (a hosted database without `rds_superuser`, or PostGIS not installed). The migration fails and rolls back, leaving the old tables intact. Mitigation: the README's requirement, and a migration test without the extension.
- **The old worker keeps running after `migrate`.** Jobs fail on the missing tables until their attempts run out. Mitigation: the deploy order above, and failed jobs are requeued on redelivery.
- **drizzle-kit's output for the generated geography column or the GiST index differs from the SQL above.** Mitigation: the migration is hand-checked and edited, and the populated-database test plus the `ST_DWithin` test exercise the real result.
- **Local volumes on the old `postgres:18` image** lack PostGIS, so the migration fails until the image is rebuilt. Mitigation: the README's `docker compose build postgres` step.
