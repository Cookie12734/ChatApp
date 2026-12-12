-- The previous raw UPSERT stored local wall times in timestamp columns.
-- Interpret existing rows in the session time zone used by that writer.
ALTER TABLE "RateLimitBucket"
  ALTER COLUMN "resetAt" TYPE TIMESTAMPTZ(3) USING "resetAt" AT TIME ZONE current_setting('TimeZone'),
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE current_setting('TimeZone');
