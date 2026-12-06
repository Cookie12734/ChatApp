import { Prisma } from "@prisma/client";

type RateLimitBucketRow = {
  count: number;
  resetAt: Date;
};

export async function incrementRateLimitBucket(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  key: string,
  resetAt: Date,
) {
  const rows = await db.$queryRaw<RateLimitBucketRow[]>(Prisma.sql`
    INSERT INTO "RateLimitBucket" ("key", "count", "resetAt", "updatedAt")
    VALUES (${key}, 1, ${resetAt}, CURRENT_TIMESTAMP)
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN "RateLimitBucket"."resetAt" <= CURRENT_TIMESTAMP THEN 1
        ELSE "RateLimitBucket"."count" + 1
      END,
      "resetAt" = CASE
        WHEN "RateLimitBucket"."resetAt" <= CURRENT_TIMESTAMP THEN EXCLUDED."resetAt"
        ELSE "RateLimitBucket"."resetAt"
      END,
      "updatedAt" = CURRENT_TIMESTAMP
    -- Match the session-zone interpretation used by the expiry comparison above.
    RETURNING "count", "resetAt"::timestamptz AS "resetAt"
  `);
  const bucket = rows[0];

  if (!bucket) {
    throw new Error("Rate limit bucket was not returned");
  }

  return bucket;
}
