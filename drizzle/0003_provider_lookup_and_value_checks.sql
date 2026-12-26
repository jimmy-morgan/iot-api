CREATE TABLE "providers" (
	"id" smallint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "providers_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 32767 START WITH 1 CACHE 1),
	"code" text NOT NULL,
	CONSTRAINT "uq_providers_code" UNIQUE("code")
);
--> statement-breakpoint
INSERT INTO "providers" ("code") VALUES ('Paxafe'), ('Tive'), ('TagnTrac'), ('Others'), ('Elpro'), ('kn'), ('peli'), ('tempmate');--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "provider_id" smallint;--> statement-breakpoint
UPDATE "devices" SET "provider_id" = "providers"."id" FROM "providers" WHERE "providers"."code" = "devices"."provider";--> statement-breakpoint
ALTER TABLE "devices" ALTER COLUMN "provider_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "fk_devices_provider_id" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_devices_provider_id" ON "devices" USING btree ("provider_id");--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "provider";--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "ck_devices_type" CHECK ("devices"."type" IN ('Passive', 'Active', 'ELD', 'AIS', 'ADS'));--> statement-breakpoint
ALTER TABLE "readings" ADD CONSTRAINT "ck_readings_location_source" CHECK ("readings"."location_source" IN ('GPS', 'WiFi', 'Cellular'));--> statement-breakpoint
ALTER TABLE "readings" ADD CONSTRAINT "ck_readings_location_accuracy_category" CHECK ("readings"."location_accuracy_category" IN ('High', 'Medium', 'Low'));
