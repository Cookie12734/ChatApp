// Run against two local app instances and a disposable database (see README).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { createTRPCClient, httpLink } from "@trpc/client";
import { encode } from "next-auth/jwt";
import superjson from "superjson";

const writer = process.env.CHAT_BENCH_WRITER;
const reader = process.env.CHAT_BENCH_READER;
const databaseUrl = process.env.DATABASE_URL;
const secret = process.env.AUTH_SECRET;
assert.ok(writer && reader && writer !== reader && secret && databaseUrl);
for (const url of [writer, reader, databaseUrl]) {
  assert.ok(
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname),
  );
}
assert.equal(
  process.env.CHAT_BENCH_DISPOSABLE,
  "yes",
  "Use a disposable test database",
);
const members = Number(process.argv[2] ?? 100);
const messages = Number(process.argv[3] ?? 60);
const roomCount = Number(process.argv[4] ?? 1);
assert.ok(Number.isInteger(members) && members >= 2 && members <= 250);
assert.ok(
  Number.isInteger(messages) && messages >= 1 && messages <= members * 10,
);
assert.ok(Number.isInteger(roomCount) && roomCount >= 1 && roomCount <= 20);

const db = new PrismaClient();
const run = randomUUID();
const totalMembers = roomCount * members;
const ids = Array.from({ length: totalMembers + 1 }, (_, i) => `${run}-${i}`);
const stop = new AbortController();
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]);
const readers = [];
const received = ids.map(() => new Map());
const started = Array.from({ length: roomCount }, () => new Map());
const salt = "authjs.session-token";
const rooms = [];

async function openStream(origin, cookie, index) {
  const response = await fetch(`${origin}/api/chat/events`, {
    headers: { cookie },
    signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  const ready = Promise.withResolvers();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) throw new Error("SSE closed before benchmark ended");
      pending += value;
      let end;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (frame.startsWith("retry:")) ready.resolve();
        if (!frame.startsWith("event: chat\n")) continue;
        const event = JSON.parse(frame.slice(frame.indexOf("data: ") + 6));
        if (event.kind !== "server") continue;
        assert.equal(
          event.serverId,
          rooms[Math.floor(index / members)]?.id,
          "wrong audience",
        );
        assert.ok(
          !received[index].has(event.messageId),
          "duplicate notification",
        );
        received[index].set(event.messageId, performance.now());
      }
    }
  })().catch((error) => {
    ready.reject(error);
    if (stop.signal.aborted) return;
    stop.abort(error);
    throw error;
  });
  // Observe asynchronous stream failures while other connections are opening.
  void pump.catch(() => {});
  readers.push(pump);
  await ready.promise;
}

try {
  await db.user.createMany({
    data: ids.map((id) => ({ id, userId: id, name: "Load fixture" })),
  });
  for (let room = 0; room < roomCount; room++) {
    const participants = ids.slice(room * members, (room + 1) * members);
    rooms.push(
      await db.chatServer.create({
        data: {
          name: "Load fixture",
          createdById: participants[0],
          members: { create: participants.map((userId) => ({ userId })) },
          channels: { create: { name: "general" } },
        },
        include: { channels: true },
      }),
    );
  }
  const cookies = await Promise.all(
    ids.map(
      async (sub) =>
        `${salt}=${await encode({
          salt,
          secret,
          token: { sub, sessionVersion: 0 },
          maxAge: 300,
        })}`,
    ),
  );
  for (let i = 0; i < ids.length; i += 20) {
    await Promise.all(
      cookies
        .slice(i, i + 20)
        .map((cookie, j) => openStream(reader, cookie, i + j)),
    );
  }
  const clients = cookies.slice(0, totalMembers).map((cookie) =>
    createTRPCClient({
      links: [
        httpLink({
          url: `${writer}/api/trpc`,
          transformer: superjson,
          headers: { cookie },
        }),
      ],
    }),
  );
  const begin = performance.now();
  for (let i = 0; i < messages * roomCount; i += 10) {
    await Promise.all(
      Array.from(
        { length: Math.min(10, messages * roomCount - i) },
        async (_, j) => {
          const room = (i + j) % roomCount;
          const server = rooms[room];
          const sender =
            room * members + (Math.floor((i + j) / roomCount) % members);
          const start = performance.now();
          const message = await clients[sender].server.sendMessage.mutate({
            serverId: server.id,
            channelId: server.channels[0].id,
            clientId: randomUUID(),
            content: `load-${i + j}`,
          });
          started[room].set(message.id, start);
        },
      ),
    );
  }
  while (
    received.slice(0, totalMembers).some((events) => events.size < messages)
  ) {
    await sleep(10, undefined, { signal });
  }
  const elapsed = performance.now() - begin;
  const delays = [];
  for (let index = 0; index < totalMembers; index++) {
    const events = received[index];
    assert.equal(events.size, messages);
    for (const [id, sent] of started[Math.floor(index / members)]) {
      assert.ok(events.has(id), "missing notification");
      delays.push(events.get(id) - sent);
    }
  }
  assert.equal(
    received[totalMembers].size,
    0,
    "non-member received a server event",
  );
  const where = { serverId: { in: rooms.map((room) => room.id) } };
  assert.equal(await db.serverMessage.count({ where }), messages * roomCount);
  assert.equal(
    await db.chatEvent.count({ where }),
    0,
    "expected NATS transport",
  );
  signal.throwIfAborted();
  delays.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      connections: ids.length,
      rooms: roomCount,
      messages: messages * roomCount,
      deliveries: delays.length,
      elapsedMs: Math.round(elapsed),
      sendToReceiveP95Ms: Math.round(
        delays[Math.ceil(delays.length * 0.95) - 1],
      ),
    }),
  );
} finally {
  stop.abort();
  await Promise.allSettled(readers);
  await db.chatServer.deleteMany({
    where: { id: { in: rooms.map((room) => room.id) } },
  });
  await db.user.deleteMany({ where: { id: { in: ids } } });
  await db.$disconnect();
}
