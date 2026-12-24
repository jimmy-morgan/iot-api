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
CREATE TABLE "readings" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uuid" uuid DEFAULT uuidv7() NOT NULL,
	"device_id" bigint NOT NULL,
	"timestamp" bigint NOT NULL,
	"temperature" double precision,
	"humidity" double precision,
	"light_level" double precision,
	"accelerometer_x" double precision,
	"accelerometer_y" double precision,
	"accelerometer_z" double precision,
	"accelerometer_magnitude" double precision,
	"latitude" double precision,
	"longitude" double precision,
	"location_accuracy" double precision,
	"location_accuracy_category" text,
	"location_source" text,
	"full_address" text,
	"battery_level" double precision,
	"cellular_dbm" double precision,
	"wifi_access_points" integer,
	"location" geography(Point, 4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography) STORED,
	CONSTRAINT "uq_readings_uuid" UNIQUE("uuid"),
	CONSTRAINT "uq_readings_device_ts" UNIQUE("device_id","timestamp")
);
--> statement-breakpoint
CREATE TABLE "reading_payloads" (
	"reading_id" bigint PRIMARY KEY NOT NULL,
	"tive_payload" jsonb,
	"paxafe_sensor" jsonb NOT NULL,
	"paxafe_location" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reading_payloads" ADD CONSTRAINT "fk_reading_payloads_reading_id" FOREIGN KEY ("reading_id") REFERENCES "public"."readings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "readings" ADD CONSTRAINT "fk_readings_device_id" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_readings_location" ON "readings" USING gist ("location");--> statement-breakpoint
INSERT INTO "devices" ("imei", "name", "provider", "type", "first_seen_at", "last_seen_at")
SELECT latest.device_imei, latest.device_id, latest.provider, latest.type, span.first_seen_at, span.last_seen_at
FROM (
	SELECT DISTINCT ON (device_imei) device_imei, device_id, provider, type
	FROM paxafe_sensors
	ORDER BY device_imei, timestamp DESC, id DESC
) latest
JOIN (
	SELECT device_imei, min(timestamp) AS first_seen_at, max(timestamp) AS last_seen_at
	FROM paxafe_sensors
	GROUP BY device_imei
) span USING (device_imei);
--> statement-breakpoint
INSERT INTO "readings" (
	"uuid", "device_id", "timestamp",
	"temperature", "humidity", "light_level",
	"accelerometer_x", "accelerometer_y", "accelerometer_z", "accelerometer_magnitude",
	"latitude", "longitude", "location_accuracy", "location_accuracy_category", "location_source", "full_address",
	"battery_level", "cellular_dbm", "wifi_access_points"
)
SELECT
	s.uuid, d.id, s.timestamp,
	s.temperature, s.humidity, s.light_level,
	s.accelerometer_x, s.accelerometer_y, s.accelerometer_z, s.accelerometer_magnitude,
	l.latitude, l.longitude, l.location_accuracy, l.location_accuracy_category, l.location_source, l.full_address,
	l.battery_level, l.cellular_dbm, l.wifi_access_points
FROM paxafe_sensors s
LEFT JOIN paxafe_locations l ON l.sensor_id = s.id
JOIN devices d ON d.imei = s.device_imei
ORDER BY s.id;
--> statement-breakpoint
INSERT INTO "reading_payloads" ("reading_id", "tive_payload", "paxafe_sensor", "paxafe_location")
SELECT
	r.id,
	NULL,
	jsonb_build_object(
		'device_id', s.device_id,
		'device_imei', s.device_imei,
		'timestamp', s.timestamp,
		'provider', s.provider,
		'type', s.type,
		'temperature', s.temperature,
		'humidity', s.humidity,
		'light_level', s.light_level,
		'accelerometer', CASE
			WHEN s.accelerometer_x IS NULL AND s.accelerometer_y IS NULL
				AND s.accelerometer_z IS NULL AND s.accelerometer_magnitude IS NULL THEN NULL
			ELSE jsonb_build_object(
				'x', s.accelerometer_x,
				'y', s.accelerometer_y,
				'z', s.accelerometer_z,
				'magnitude', s.accelerometer_magnitude
			)
		END
	),
	jsonb_build_object(
		'device_id', s.device_id,
		'device_imei', s.device_imei,
		'timestamp', s.timestamp,
		'provider', s.provider,
		'type', s.type,
		'latitude', l.latitude,
		'longitude', l.longitude,
		'location_accuracy', l.location_accuracy,
		'location_accuracy_category', l.location_accuracy_category,
		'location_source', l.location_source,
		'address', jsonb_build_object('full_address', l.full_address),
		'battery_level', l.battery_level,
		'cellular_dbm', l.cellular_dbm,
		'wifi_access_points', l.wifi_access_points
	)
FROM readings r
JOIN paxafe_sensors s ON s.uuid = r.uuid
LEFT JOIN paxafe_locations l ON l.sensor_id = s.id;
--> statement-breakpoint
DO $$
BEGIN
	IF (SELECT count(*) FROM readings) <> (SELECT count(*) FROM paxafe_sensors)
		OR (SELECT count(*) FROM reading_payloads) <> (SELECT count(*) FROM readings) THEN
		RAISE EXCEPTION 'devices_readings: copied row counts differ from paxafe_sensors';
	END IF;
END $$;
--> statement-breakpoint
DROP TABLE "paxafe_locations";--> statement-breakpoint
DROP TABLE "paxafe_sensors";
