ALTER TABLE "providers" RENAME COLUMN "code" TO "name";--> statement-breakpoint
ALTER TABLE "providers" RENAME CONSTRAINT "uq_providers_code" TO "uq_providers_name";--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "received_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
UPDATE "readings" SET "created_at" = uuid_extract_timestamp("uuid");--> statement-breakpoint
ALTER TABLE "readings" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "readings" ALTER COLUMN "created_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "readings" ADD CONSTRAINT "ck_readings_battery_level" CHECK ("readings"."battery_level" BETWEEN 0 AND 100);
