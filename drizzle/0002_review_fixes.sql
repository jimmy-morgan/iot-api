CREATE TABLE "quarantined_payloads" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uuid" uuid DEFAULT uuidv7() NOT NULL,
	"stage" text NOT NULL,
	"body_sha256" text NOT NULL,
	"reason" text NOT NULL,
	"device_imei" text,
	"entry_time_epoch" bigint,
	"body" jsonb NOT NULL,
	"receive_count" integer DEFAULT 1 NOT NULL,
	"first_received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"replayed_at" timestamp with time zone,
	"replay_job_id" text,
	CONSTRAINT "uq_quarantined_payloads_uuid" UNIQUE("uuid"),
	CONSTRAINT "uq_quarantined_payloads_stage_body" UNIQUE("stage","body_sha256"),
	CONSTRAINT "ck_quarantined_payloads_stage" CHECK ("quarantined_payloads"."stage" IN ('validation', 'transform', 'conflict'))
);
--> statement-breakpoint
ALTER TABLE "readings" ALTER COLUMN "location_accuracy" SET DATA TYPE integer USING round("location_accuracy")::integer;--> statement-breakpoint
ALTER TABLE "readings" ALTER COLUMN "battery_level" SET DATA TYPE integer USING round("battery_level")::integer;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "account_id" bigint;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "shipment_id" text;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "probe_temperature" double precision;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "quality_flags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_quarantined_payloads_last_received" ON "quarantined_payloads" USING btree ("last_received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_readings_shipment_ts" ON "readings" USING btree ("shipment_id","timestamp") WHERE "readings"."shipment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_readings_account_ts" ON "readings" USING btree ("account_id","timestamp") WHERE "readings"."account_id" IS NOT NULL;--> statement-breakpoint
UPDATE "readings" r
SET "account_id" = (p."tive_payload"->>'AccountId')::bigint,
	"shipment_id" = COALESCE(p."tive_payload"->>'ShipmentId', p."tive_payload"->'Shipment'->>'Id')
FROM "reading_payloads" p
WHERE p."reading_id" = r."id" AND p."tive_payload" IS NOT NULL;
--> statement-breakpoint
UPDATE "reading_payloads"
SET "paxafe_location" = jsonb_set(
	jsonb_set(
		"paxafe_location",
		'{location_accuracy}',
		CASE WHEN jsonb_typeof("paxafe_location"->'location_accuracy') = 'number'
			THEN to_jsonb(round(("paxafe_location"->>'location_accuracy')::numeric)::integer)
			ELSE COALESCE("paxafe_location"->'location_accuracy', 'null'::jsonb) END
	),
	'{battery_level}',
	CASE WHEN jsonb_typeof("paxafe_location"->'battery_level') = 'number'
		THEN to_jsonb(round(("paxafe_location"->>'battery_level')::numeric)::integer)
		ELSE COALESCE("paxafe_location"->'battery_level', 'null'::jsonb) END
)
WHERE jsonb_typeof("paxafe_location"->'location_accuracy') = 'number'
	OR jsonb_typeof("paxafe_location"->'battery_level') = 'number';
