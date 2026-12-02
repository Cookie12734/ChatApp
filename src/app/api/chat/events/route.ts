import { auth } from "~/features/auth";
import {
  canOpenChatEventConnection,
  canReceiveChatEvent,
  subscribeToChatEvents,
} from "~/server/chat-events";
import { createChatHeartbeat } from "~/server/chat-heartbeat";
import { db } from "~/server/db";
import { enforceRateLimits } from "~/server/rate-limit";
import { RateLimitExceededError } from "~/server/rate-limit-policy";

export const runtime = "nodejs";

const maxConnectionsPerUser = 3;
const globalForChatStreams = globalThis as unknown as {
  chatEventConnectionCounts?: Map<string, number>;
  chatHeartbeat?: ReturnType<typeof createChatHeartbeat>;
};
const connectionCounts = (globalForChatStreams.chatEventConnectionCounts ??=
  new Map<string, number>());
const heartbeat = (globalForChatStreams.chatHeartbeat ??=
  createChatHeartbeat(db));

function acquireConnection(userId: string) {
  const count = connectionCounts.get(userId) ?? 0;
  if (!canOpenChatEventConnection(count, maxConnectionsPerUser)) return;

  connectionCounts.set(userId, count + 1);
  return () => {
    const currentCount = connectionCounts.get(userId) ?? 1;
    if (currentCount <= 1) {
      connectionCounts.delete(userId);
    } else {
      connectionCounts.set(userId, currentCount - 1);
    }
  };
}

export async function GET(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;

  if (!userId) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    await enforceRateLimits([
      {
        limit: 30,
        scope: "chat:sse:user",
        subject: userId,
        windowMs: 60_000,
      },
    ]);
  } catch (error) {
    if (error instanceof RateLimitExceededError) {
      return new Response("Too many connections", {
        headers: { "Retry-After": String(error.retryAfterSeconds) },
        status: 429,
      });
    }
    throw error;
  }

  const releaseConnection = acquireConnection(userId);
  if (!releaseConnection) {
    return new Response("Too many open connections", {
      headers: { "Retry-After": "10" },
      status: 429,
    });
  }

  if (connectionCounts.get(userId) === 1) {
    // Short sessions should still register their visit before the first batch.
    const now = new Date();
    void db.user
      .updateMany({
        where: {
          id: userId,
          OR: [
            { lastSeenAt: null },
            { lastSeenAt: { lt: new Date(now.getTime() - 15_000) } },
          ],
        },
        data: { lastSeenAt: now },
      })
      .catch(() => console.error("Failed to record chat presence"));
  }

  const memberships = await db.serverMember
    .findMany({ where: { userId }, select: { serverId: true } })
    .catch((error) => {
      releaseConnection();
      throw error;
    });
  const serverIds = new Set(memberships.map(({ serverId }) => serverId));
  const expiresAt = Math.min(
    Date.parse(session.expires),
    session.tokenExpiresAt ?? Infinity,
  );
  const encoder = new TextEncoder();
  let cleanup: (() => void) | undefined;
  let ready: Promise<void> | undefined;

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false;
        let unsubscribe: (() => void) | undefined;
        let unwatch: (() => void) | undefined;
        let verifiedAt = Date.now();
        // A publisher can briefly lose the broker while this gateway stays connected.
        const syncInterval = 120_000 + Math.random() * 60_000;
        let nextSync = Date.now() + syncInterval;
        const close = () => {
          if (closed) return;
          cleanup?.();
          controller.close();
        };
        const enqueue = (value: string | Uint8Array) => {
          if (closed) return;
          const frame =
            typeof value === "string" ? encoder.encode(value) : value;
          if (
            Date.now() >= expiresAt ||
            Date.now() - verifiedAt > 30_000 ||
            frame.byteLength > (controller.desiredSize ?? 0)
          ) {
            cleanup?.();
            controller.error(new Error("Chat stream needs to reconnect"));
            return;
          }
          controller.enqueue(frame);
        };
        cleanup = () => {
          if (closed) return;
          closed = true;
          unsubscribe?.();
          unwatch?.();
          releaseConnection();
          request.signal.removeEventListener("abort", close);
        };
        request.signal.addEventListener("abort", close, { once: true });
        if (request.signal.aborted) {
          close();
          return;
        }

        ready = subscribeToChatEvents(
          db,
          {
            listener(event, frame) {
              if (canReceiveChatEvent(event, userId, serverIds)) {
                enqueue(
                  frame ?? `event: chat\ndata: ${JSON.stringify(event)}\n\n`,
                );
              }
            },
            serverIds,
            userId,
          },
          close,
        )
          .then((release) => {
            if (closed) {
              release();
              return;
            }
            unsubscribe = release;
            unwatch = heartbeat.watch(userId, {
              expiresAt,
              sessionVersion: session.sessionVersion ?? 0,
              serverIds,
              close,
              heartbeat() {
                verifiedAt = Date.now();
                if (process.env.CHAT_NATS_SERVERS && verifiedAt >= nextSync) {
                  enqueue("event: sync\ndata: {}\n\n");
                  nextSync = verifiedAt + syncInterval;
                } else {
                  enqueue(": keep-alive\n\n");
                }
              },
            });
            enqueue(`retry: ${3000 + Math.floor(Math.random() * 3000)}\n\n`);
          })
          .catch(() => {
            console.error("Failed to subscribe to chat events");
            enqueue(`retry: ${5000 + Math.floor(Math.random() * 5000)}\n\n`);
            close();
          });
      },
      cancel() {
        cleanup?.();
      },
    },
    { highWaterMark: 64 * 1024, size: (frame) => frame.byteLength },
  );
  await ready;

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-cache, no-transform",
      "Content-Type": "text/event-stream",
      "X-Accel-Buffering": "no",
    },
  });
}
