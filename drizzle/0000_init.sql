CREATE TABLE "paxafe_locations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uuid" uuid DEFAULT uuidv7() NOT NULL,
	"sensor_id" bigint NOT NULL,
	"device_id" text NOT NULL,
	"device_imei" text NOT NULL,
	"timestamp" bigint NOT NULL,
	"provider" text NOT NULL,
	"type" text NOT NULL,
	"latitude" double precision NOT NULL,
	"longitude" double precision NOT NULL,
	"location_accuracy" double precision,
	"location_accuracy_category" text,
	"location_source" text,
	"full_address" text,
	"battery_level" double precision,
	"cellular_dbm" double precision,
	"wifi_access_points" integer,
	CONSTRAINT "uq_paxafe_locations_uuid" UNIQUE("uuid"),
	CONSTRAINT "uq_paxafe_locations_imei_ts" UNIQUE("device_imei","timestamp"),
	CONSTRAINT "uq_paxafe_locations_sensor_id" UNIQUE("sensor_id")
);
--> statement-breakpoint
CREATE TABLE "paxafe_sensors" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uuid" uuid DEFAULT uuidv7() NOT NULL,
	"device_id" text NOT NULL,
	"device_imei" text NOT NULL,
	"timestamp" bigint NOT NULL,
	"provider" text NOT NULL,
	"type" text NOT NULL,
	"temperature" double precision,
	"humidity" double precision,
	"light_level" double precision,
	"accelerometer_x" double precision,
	"accelerometer_y" double precision,
	"accelerometer_z" double precision,
	"accelerometer_magnitude" double precision,
	CONSTRAINT "uq_paxafe_sensors_uuid" UNIQUE("uuid"),
	CONSTRAINT "uq_paxafe_sensors_imei_ts" UNIQUE("device_imei","timestamp")
);
--> statement-breakpoint
ALTER TABLE "paxafe_locations" ADD CONSTRAINT "fk_paxafe_locations_sensor_id" FOREIGN KEY ("sensor_id") REFERENCES "public"."paxafe_sensors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_paxafe_locations_device_ts" ON "paxafe_locations" USING btree ("device_id","timestamp");--> statement-breakpoint
CREATE INDEX "ix_paxafe_sensors_device_ts" ON "paxafe_sensors" USING btree ("device_id","timestamp");