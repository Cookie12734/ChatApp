import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as policy from "./notification-policy.ts";

function loadPush(after, sendNotification) {
  const dependencies = {
    "next/server": { after },
    "~/env": {
      env: {
        VAPID_SUBJECT: "mailto:test@example.com",
        VAPID_PUBLIC_KEY: "test-public",
        VAPID_PRIVATE_KEY: "test-private",
      },
    },
    "~/features/notification/server/notification-policy": policy,
    "web-push": { default: { sendNotification } },
  };
  // Load the real implementation with only its environment and I/O replaced.
  const { outputText } = ts.transpileModule(
    readFileSync(new URL("./push.ts", import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  const exports = {};
  new Function("require", "exports", outputText)((name) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

test("push runs after the response and handles delivery failures", async (t) => {
  const callbacks = [];
  const errors = [];
  const deliveries = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const push = loadPush(
    (callback) => callbacks.push(callback),
    async (_subscription, payload) => deliveries.push(JSON.parse(payload)),
  );
  let settingsReads = 0;
  const database = {
    notificationPreference: {
      findUnique: async () => {
        settingsReads++;
        return null;
      },
    },
    pushSubscription: {
      findMany: async () => [
        {
          id: "device",
          endpoint: "https://fcm.googleapis.com/test",
          auth: "a",
          p256dh: "p",
        },
      ],
      updateMany: async () => {},
    },
  };
  const input = {
    kind: "DIRECT_MESSAGE",
    recipientId: "recipient",
    body: "private message",
  };
  push.schedulePushNotification(database, input);
  assert.equal(settingsReads, 0);
  assert.equal(deliveries.length, 0);
  await callbacks.shift()();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].body, "新しいメッセージがあります");

  database.notificationPreference.findUnique = async () => {
    throw new Error("database unavailable");
  };
  push.schedulePushNotification(database, input);
  await assert.doesNotReject(callbacks.shift());
  assert.equal(errors.length, 1);
});

test("delivery uses active recipient subscriptions and checks stored endpoints", async () => {
  const delivered = [];
  const push = loadPush(undefined, async ({ endpoint }) =>
    delivered.push(endpoint),
  );
  const valid = "https://fcm.googleapis.com/example-device";
  const updated = [];
  const result = await push.sendPushNotification(
    {
      notificationPreference: { findUnique: async () => null },
      pushSubscription: {
        findMany: async ({ where }) => {
          const cutoff = where.OR[1].expirationTime.gt;
          assert.ok(cutoff instanceof Date);
          assert.ok(Math.abs(Date.now() - cutoff.getTime()) < 10_000);
          assert.deepEqual(where, {
            userId: "viewer",
            OR: [{ expirationTime: null }, { expirationTime: { gt: cutoff } }],
          });
          return [
            { id: "valid", endpoint: valid },
            { id: "legacy", endpoint: "https://example.invalid/device" },
          ];
        },
        updateMany: async ({ where }) => updated.push(where.id),
      },
    },
    { kind: "GROUP_MESSAGE", recipientId: "viewer" },
  );
  assert.deepEqual(delivered, [valid]);
  assert.deepEqual(updated, ["valid"]);
  assert.deepEqual(result, { delivered: 1 });
});

test("only the failed subscription version is retired and provider details stay out of logs", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const subscriptions = [410, 404, 503].map((status) => ({
    id: String(status),
    endpoint: `https://fcm.googleapis.com/${status}`,
    auth: "test-auth",
    p256dh: "test-key",
    expirationTime: null,
    lastUsedAt: new Date(0),
  }));
  const push = loadPush(undefined, async ({ endpoint }) => {
    throw Object.assign(new Error("simulated provider response"), {
      statusCode: Number(new URL(endpoint).pathname.slice(1)),
      endpoint,
    });
  });
  const removed = [];
  await push.sendPushNotification(
    {
      notificationPreference: { findUnique: async () => null },
      pushSubscription: {
        findMany: async () => subscriptions,
        deleteMany: async ({ where }) => removed.push(where),
      },
    },
    { kind: "DIRECT_MESSAGE", recipientId: "viewer" },
  );
  assert.deepEqual(
    removed,
    subscriptions
      .slice(0, 2)
      .map(({ endpoint: _endpoint, ...version }) => version),
  );
  assert.deepEqual(errors, [["Failed to send push notification", 503]]);
});
