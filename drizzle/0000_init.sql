CREATE EXTENSION IF NOT EXISTS postgis;--> statement-breakpoint
CREATE TABLE "devices" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uuid" uuid DEFAULT uuidv7() NOT NULL,
	"imei" text NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"type" text NOT NULL,
	"first_seen_at" bigint NOT NULL,
	"last_seen_at" bigint NOT NULL,
	CONSTRAINT "uq_devices_uuid" UNIQUE("uuid"),
	CONSTRAINT "uq_devices_imei" UNIQUE("imei"),
	CONSTRAINT "ck_devices_name_length" CHECK (char_length("devices"."name") <= 255)
);
--> statement-breakpoint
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
CREATE TABLE "reading_payloads" (
	"reading_id" bigint PRIMARY KEY NOT NULL,
	"tive_payload" jsonb NOT NULL,
	"paxafe_sensor" jsonb NOT NULL,
	"paxafe_location" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "readings" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uuid" uuid DEFAULT uuidv7() NOT NULL,
	"device_id" bigint NOT NULL,
	"timestamp" bigint NOT NULL,
	"account_id" bigint,
	"shipment_id" text,
	"temperature" double precision,
	"probe_temperature" double precision,
	"humidity" double precision,
	"light_level" double precision,
	"accelerometer_x" double precision,
	"accelerometer_y" double precision,
	"accelerometer_z" double precision,
	"accelerometer_magnitude" double precision,
	"latitude" double precision,
	"longitude" double precision,
	"location_accuracy" integer,
	"location_accuracy_category" text,
	"location_source" text,
	"full_address" text,
	"battery_level" integer,
	"cellular_dbm" double precision,
	"wifi_access_points" integer,
	"quality_flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"location" geography(Point, 4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography) STORED,
	CONSTRAINT "uq_readings_uuid" UNIQUE("uuid"),
	CONSTRAINT "uq_readings_device_ts" UNIQUE("device_id","timestamp")
);
--> statement-breakpoint
ALTER TABLE "reading_payloads" ADD CONSTRAINT "fk_reading_payloads_reading_id" FOREIGN KEY ("reading_id") REFERENCES "public"."readings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "readings" ADD CONSTRAINT "fk_readings_device_id" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_quarantined_payloads_last_received" ON "quarantined_payloads" USING btree ("last_received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_readings_location" ON "readings" USING gist ("location");--> statement-breakpoint
CREATE INDEX "ix_readings_shipment_ts" ON "readings" USING btree ("shipment_id","timestamp") WHERE "readings"."shipment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_readings_account_ts" ON "readings" USING btree ("account_id","timestamp") WHERE "readings"."account_id" IS NOT NULL;