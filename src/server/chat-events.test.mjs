import assert from "node:assert/strict";
import test from "node:test";
import { createChatBroker } from "./nats-chat-events.ts";
import { createChatHeartbeat } from "./chat-heartbeat.ts";

import {
  canOpenChatEventConnection,
  canReceiveChatEvent,
  getChatEventRecord,
  shouldReplayLocalChatEvent,
  takePendingLocalEventIds,
} from "./chat-events.ts";

test("server structure events reach former members but never unrelated users", () => {
  const event = {
    kind: "server-state",
    serverId: "server-a",
    userIds: ["member", "removed"],
  };
  assert.equal(canReceiveChatEvent(event, "removed", new Set()), true);
  assert.equal(
    canReceiveChatEvent(event, "outsider", new Set(["server-a"])),
    false,
  );
  assert.deepEqual(getChatEventRecord(event).audienceIds, [
    "member",
    "removed",
  ]);
});

test("chat event records target direct participants without server fanout", () => {
  assert.deepEqual(
    getChatEventRecord({
      change: "created",
      kind: "direct",
      messageId: "message-a",
      userIds: ["me", "friend"],
    }),
    {
      audienceIds: ["me", "friend"],
      kind: "direct",
      payload: {
        change: "created",
        kind: "direct",
        messageId: "message-a",
        userIds: ["me", "friend"],
      },
      serverId: null,
    },
  );
  assert.deepEqual(
    getChatEventRecord({
      change: "created",
      channelId: "general",
      kind: "server",
      messageId: "message-b",
      senderId: "owner",
      serverId: "server-a",
    }),
    {
      audienceIds: [],
      kind: "server",
      payload: {
        change: "created",
        channelId: "general",
        kind: "server",
        messageId: "message-b",
        senderId: "owner",
        serverId: "server-a",
      },
      serverId: "server-a",
    },
  );
});

test("chat event recipients are filtered by participant or server membership", () => {
  const serverIds = new Set(["server-a"]);

  assert.equal(
    canReceiveChatEvent(
      {
        change: "created",
        kind: "direct",
        messageId: "message-a",
        userIds: ["me", "friend"],
      },
      "me",
      serverIds,
    ),
    true,
  );
  assert.equal(
    canReceiveChatEvent(
      {
        change: "created",
        kind: "direct",
        messageId: "message-a",
        userIds: ["other", "friend"],
      },
      "me",
      serverIds,
    ),
    false,
  );
  assert.equal(
    canReceiveChatEvent(
      {
        change: "created",
        channelId: "general",
        kind: "server",
        messageId: "message-b",
        senderId: "friend",
        serverId: "server-a",
      },
      "me",
      serverIds,
    ),
    true,
  );
});

test("chat event connections stop at the configured per-user limit", () => {
  assert.equal(canOpenChatEventConnection(2, 3), true);
  assert.equal(canOpenChatEventConnection(3, 3), false);
});

test("local chat event IDs are drained even when no subscriber targets them", () => {
  const localEventVersions = new Map(["1", "3", "4", "5"].map((id) => [id, 1]));

  assert.deepEqual(takePendingLocalEventIds(localEventVersions, 2n, 2), [
    3n,
    4n,
  ]);
  assert.deepEqual([...localEventVersions.keys()], ["3", "4", "5"]);
  assert.deepEqual(takePendingLocalEventIds(localEventVersions, 4n), [5n]);
  assert.deepEqual([...localEventVersions.keys()], ["5"]);
});

test("a local event is replayed when the subscriber set changed", () => {
  assert.equal(shouldReplayLocalChatEvent(3, 3), false);
  assert.equal(shouldReplayLocalChatEvent(3, 4), true);
  assert.equal(shouldReplayLocalChatEvent(undefined, 4), true);
});

test("broker shares exact subjects across tabs, isolates audiences and releases the last subscription", async () => {
  const channels = new Map();
  const closed = Promise.withResolvers();
  const broker = createChatBroker({
    closed: () => closed.promise,
    flush: async () => {},
    publish: (name, payload) =>
      channels.get(name)?.(null, { json: () => JSON.parse(payload) }),
    subscribe: (name, { callback }) => {
      assert.ok(!channels.has(name));
      channels.set(name, callback);
      return { unsubscribe: () => channels.delete(name) };
    },
  });
  const events = [];
  let closedTabs = 0;
  const listen = (id, servers) =>
    broker.subscribe(id, new Set(servers), {
      event: (e) => events.push([id, e.kind, e.userIds]),
      disconnect: () => {
        closedTabs++;
      },
    });
  const removeA = await listen("a", ["room"]);
  const removeTab = await listen("a", ["room"]);
  const removeB = await listen("b.*", []);
  assert.equal(channels.size, 3);
  await broker.publish({ kind: "server", serverId: "room" });
  removeA();
  await broker.publish({
    kind: "server-state",
    serverId: "room",
    userIds: ["a", "b.*", "a"],
  });
  removeTab();
  assert.equal(channels.size, 1);
  await broker.publish({ kind: "typing", userIds: ["a"] });
  assert.deepEqual(events, [
    ["a", "server", undefined],
    ["a", "server", undefined],
    ["a", "server-state", ["a"]],
    ["b.*", "server-state", ["b.*"]],
  ]);
  closed.resolve();
  await closed.promise;
  assert.equal(closedTabs, 1);
  removeB();
  assert.equal(channels.size, 0);
});

test("heartbeat batches unique users and drops revoked, expired and changed memberships", async () => {
  const reads = [],
    writes = [],
    drops = [],
    kept = [];
  const monitor = createChatHeartbeat({
    user: {
      findMany: async ({ where }) => {
        reads.push(where.id.in);
        return where.id.in
          .filter((id) => id !== "deleted")
          .map((id) => ({
            id,
            sessionVersion: 1,
            serverMemberships: [{ serverId: "room" }],
          }));
      },
      updateMany: async ({ where }) => writes.push(where.id.in),
    },
  });
  const stops = [];
  function watch(id, label, overrides = {}) {
    stops.push(
      monitor.watch(id, {
        expiresAt: Date.now() + 60000,
        sessionVersion: 1,
        serverIds: new Set(["room"]),
        heartbeat: () => kept.push(label),
        close: () => drops.push(label),
        ...overrides,
      }),
    );
  }
  try {
    for (let i = 0; i < 257; i++) watch(String(i), i);
    watch("0", "revoked tab", { sessionVersion: 0 });
    watch("0", "expired tab", { expiresAt: 0 });
    watch("1", "removed membership", { serverIds: new Set(["other"]) });
    watch("deleted", "deleted user");
    await monitor.refresh();
    assert.deepEqual(
      reads.map((r) => r.length),
      [256, 2],
    );
    assert.equal(writes.flat().length, 257);
    assert.equal(kept.length, 257);
    assert.deepEqual(drops, [
      "revoked tab",
      "expired tab",
      "removed membership",
      "deleted user",
    ]);
  } finally {
    stops.forEach((stop) => stop());
  }
});
