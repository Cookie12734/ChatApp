import { headers } from "next/headers";

import { Prisma } from "@prisma/client";
import { env } from "~/env";
import {
  createRateLimitKey,
  getRateLimitSubjectFromHeaders,
  getRetryAfterSeconds,
  RateLimitExceededError,
  shouldTrustProxyHeaders,
  type RateLimitRule,
} from "~/server/rate-limit-policy";
import { db } from "~/server/db";
import { incrementRateLimitBucket } from "./rate-limit-bucket";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const EXPIRED_BUCKET_RETENTION_MS = 24 * 60 * 60 * 1000;
let nextCleanupAt = 0;

async function cleanupExpiredBuckets(now: number) {
  if (now < nextCleanupAt) return;

  nextCleanupAt = now + CLEANUP_INTERVAL_MS;
  const cutoff = new Date(now - EXPIRED_BUCKET_RETENTION_MS);

  try {
    await db.$executeRaw(
      Prisma.sql`DELETE FROM "RateLimitBucket" WHERE "resetAt" < ${cutoff}`,
    );
  } catch {
    nextCleanupAt = 0;
  }
}

async function enforceRateLimit(rule: RateLimitRule) {
  const now = Date.now();
  const resetAt = new Date(now + rule.windowMs);
  const key = createRateLimitKey(rule.scope, rule.subject);
  const bucket = await incrementRateLimitBucket(db, key, resetAt);

  await cleanupExpiredBuckets(now);

  if (bucket.count > rule.limit) {
    throw new RateLimitExceededError(getRetryAfterSeconds(bucket.resetAt, now));
  }
}

export async function enforceRateLimits(rules: RateLimitRule[]) {
  // A rejected specific rule must not consume a later shared abuse ceiling.
  for (const rule of rules) {
    await enforceRateLimit(rule);
  }
}

export async function getRequestRateLimitSubject() {
  const requestHeaders = await headers();
  return getRateLimitSubjectFromHeaders(
    requestHeaders.get("x-forwarded-for"),
    requestHeaders.get("x-real-ip"),
    shouldTrustProxyHeaders(env.TRUST_PROXY_HEADERS, process.env.VERCEL),
  );
}
