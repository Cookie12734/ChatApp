-- Preserve links already sent by converting only the app's password-reset tokens.
-- sha256(bytea) is built in to PostgreSQL; no extension is required.
UPDATE "VerificationToken"
SET "token" = 'reset-sha256:' || encode(sha256(convert_to("token", 'UTF8')), 'hex')
WHERE "identifier" LIKE 'password-reset:%'
  AND "token" ~ '^[0-9a-f]{64}$';
