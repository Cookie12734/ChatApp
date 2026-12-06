import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

import { incrementRateLimitBucket } from "../src/server/rate-limit-bucket";
import { getRetryAfterSeconds } from "../src/server/rate-limit-policy";

const prisma = new PrismaClient();
test.afterAll(() => prisma.$disconnect());

for (const zone of ["UTC", "Asia/Tokyo", "America/New_York"]) {
  test(`期限判定と再試行時刻が一致する (${zone})`, async () => {
    const key = `e2e:retry-clock:${randomUUID()}`;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
      // PostgreSQL keeps CURRENT_TIMESTAMP fixed throughout this transaction.
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`
        SELECT date_trunc('milliseconds', CURRENT_TIMESTAMP) AS now
      `;
      const now = clock!.now.getTime();
      // Midday UTC is unambiguous in every zone under test, even on DST changes.
      const deadline = new Date(now);
      deadline.setUTCDate(deadline.getUTCDate() + 1);
      deadline.setUTCHours(12, 0, 0, 250);
      const later = new Date(deadline.getTime() + 60_000);
      const fresh = await incrementRateLimitBucket(tx, key, deadline);
      expect(fresh).toEqual({ count: 1, resetAt: deadline });
      const active = await incrementRateLimitBucket(tx, key, later);
      expect(active).toEqual({ count: 2, resetAt: deadline });
      expect(
        getRetryAfterSeconds(active.resetAt, deadline.getTime() - 61_250),
      ).toBe(62);

      // Old rows use the original writer's wall time and millisecond precision.
      for (const offset of [1, 0, -1]) {
        const oldDeadline = new Date(now + offset);
        await tx.$executeRaw`
          UPDATE "RateLimitBucket" SET "count" = 7, "resetAt" = ${oldDeadline}::timestamptz
          WHERE "key" = ${key}
        `;
        // During a DST overlap the DB can resolve a wall time to the later instant.
        // The retry instant must still match the comparison on that stored column.
        const [stored] = await tx.$queryRaw<
          { expired: boolean; deadline: Date }[]
        >`
          SELECT "resetAt" <= CURRENT_TIMESTAMP AS expired, "resetAt"::timestamptz AS deadline
          FROM "RateLimitBucket" WHERE "key" = ${key}
        `;
        const result = await incrementRateLimitBucket(tx, key, later);
        expect(result).toEqual(
          stored!.expired
            ? { count: 1, resetAt: later }
            : { count: 8, resetAt: stored!.deadline },
        );
      }
      await tx.rateLimitBucket.delete({ where: { key } });
    });
  });
}
