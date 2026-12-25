# Review fixes: PAXAFE accuracy, quarantine, deployment

A review against the take-home brief found the build solid but short on integration accuracy (35% of the grade) and deployment (15%). This change set addresses each finding in both repos.

## Integration accuracy

The PAXAFE schema examples are the Tive schema example after transformation, which fixes the expected output. `toPaxafe` now:

- rounds to the precision each PAXAFE field states (temperature 2, humidity and light 1, accelerometer 3, dBm 2 decimals; accuracy and battery to integers), half away from zero;
- derives `location_accuracy_category` from meters (High ≤ 100, Medium ≤ 1000, Low above);
- splits `FormattedAddress` into street, locality, state, postal code and country, keeping `full_address`;
- emits the schema's remaining fields (`altitude`, `tilt`, `box_open`, `cellular_network_type`, `cellular_operator`) as `null`;
- converts Fahrenheit when Celsius is missing, and turns sentinel temperatures (outside −200…200 °C, which covers 327.67 and −32768 in the samples) into `null` with a quality flag;
- returns metadata the reading keeps outside PAXAFE: `probe_temperature`, `account_id`, `shipment_id`, `quality_flags`.

The PAXAFE schemas are now applied unmodified (`widen.ts` is gone). Inbound, only `Battery.Percentage` is loosened to accept fractions, which are rounded on output.

A unit test asserts the Tive example maps to the PAXAFE examples; the only difference is `street`, which the example leaves null for "114 Hunts Point Market".

## No silent loss

- `quarantined_payloads` keeps every body the pipeline couldn't store: webhook 400s (`validation`, handed to the worker through the `tive-quarantine` queue so the API still never needs PostgreSQL), transform and PAXAFE-validation failures (`transform`), and conflicting redeliveries (`conflict`). Repeats bump `receive_count`.
- The job ID now includes a hash of the body, so a different payload for a stored device and timestamp reaches the worker, which reports `conflict` instead of a silent `duplicate`.
- `GET /api/quarantine`, `GET /api/quarantine/:uuid` and `POST /api/quarantine/:uuid/replay` expose it.

## Data model

Migration `0002_review_fixes` adds `quarantined_payloads`, the reading columns `account_id`, `shipment_id` (both with partial time-series indexes), `probe_temperature` and `quality_flags`, converts `location_accuracy` and `battery_level` to integers (rounding stored values and the same fields in stored PAXAFE JSON), and backfills account and shipment from stored Tive payloads. `GET /api/shipments/:shipment_id/readings` serves the shipment index.

## Operations

- `ADDITIONAL_API_KEYS` (label=key pairs): per-key rate-limit buckets and log labels, so the sender has its own key.
- `WORKER_IN_PROCESS` and `MIGRATE_ON_START` for single-service hosting; `POSTGRES_SSL`; `VALKEY_PASSWORD` optional.
- `render.yaml` Blueprint (API, sender, Key Value, Postgres 18 on free plans).
- GitHub Actions CI in both repos; the API's runs integration tests against the compose PostgreSQL + PostGIS and Valkey and an end-to-end smoke test of the image.
- OpenAPI 3.1 at `/docs/json`, Swagger UI at `/docs`.

## Sender

Send all samples (expected vs. actual for the 13 provided payloads), simulate a trip (seeded generator, optional excursion, shipment lookup), burst (rate-limit demo), presets for sentinels, string numbers and conflicts, a quarantine list with replay, the conflict outcome, a Dockerfile and CI.
