import type { PrismaClient } from "@prisma/client";

export type ChatEvent =
  | { kind: "server-state"; serverId: string; userIds: string[] }
  | {
      change: "created" | "deleted" | "updated";
      kind: "direct";
      messageId: string;
      userIds: string[];
    }
  | {
      groupId: string;
      kind: "group";
      userIds: string[];
      messageId?: string;
      change?: "created" | "updated";
    }
  | {
      change: "created" | "deleted" | "updated";
      channelId: string | null;
      kind: "server";
      messageId: string;
      senderId: string;
      serverId: string;
    }
  | {
      isTyping: boolean;
      kind: "typing";
      senderId: string;
      userIds: string[];
      userName: string;
    };

type ChatEventDatabase = Pick<PrismaClient, "chatEvent" | "$transaction">;

export async function publishServerState(
  db: ChatEventDatabase & Pick<PrismaClient, "serverMember">,
  serverId: string,
  formerUserIds: string[] = [],
) {
  const members = await db.serverMember.findMany({
    where: { serverId },
    select: { userId: true },
  });
  await publishChatEvent(db, {
    kind: "server-state",
    serverId,
    userIds: [
      ...new Set([...formerUserIds, ...members.map(({ userId }) => userId)]),
    ],
  });
}
// Routing audiences are private to the broker. In particular a membership-change
// event may target a former member as well as every remaining member.
function toClientChatEvent(event: ChatEvent, recipientId: string) {
  switch (event.kind) {
    case "server-state":
      return { kind: event.kind, serverId: event.serverId };
    case "group":
      return {
        kind: event.kind,
        groupId: event.groupId,
        change: event.change,
        messageId: event.messageId,
      };
    case "typing":
      return {
        kind: event.kind,
        isTyping: event.isTyping,
        senderId: event.senderId,
        userName: event.userName,
      };
    case "direct": {
      // Existing clients use the two DM participant IDs to refresh the peer.
      const peer = event.userIds.find((id) => id !== recipientId);
      return {
        kind: event.kind,
        change: event.change,
        messageId: event.messageId,
        userIds: peer ? [recipientId, peer] : [recipientId],
      };
    }
    case "server":
      return {
        kind: event.kind,
        change: event.change,
        channelId: event.channelId,
        messageId: event.messageId,
        senderId: event.senderId,
        serverId: event.serverId,
      };
  }
  event satisfies never;
  throw new Error("Unknown chat event kind");
}

export type ClientChatEvent = ReturnType<typeof toClientChatEvent>;
type ChatEventListener = (event: ClientChatEvent) => void;
type ChatEventSubscription = {
  listener: ChatEventListener;
  serverIds: ReadonlySet<string>;
  userId: string;
};

type ChatEventStreamState = {
  isPolling: boolean;
  lastEventId?: bigint;
  localEventVersions: Map<string, number>;
  pollTimer?: NodeJS.Timeout;
  subscriptionVersion: number;
  subscriptions: Map<ChatEventListener, ChatEventSubscription>;
};

const globalForChatEvents = globalThis as unknown as {
  chatEventStreamState?: ChatEventStreamState;
};
const streamState: ChatEventStreamState =
  (globalForChatEvents.chatEventStreamState ??= {
    isPolling: false,
    localEventVersions: new Map<string, number>(),
    subscriptionVersion: 0,
    subscriptions: new Map<ChatEventListener, ChatEventSubscription>(),
  });

let nextCleanupAt = 0;

export function getChatEventRecord(event: ChatEvent) {
  return {
    audienceIds: event.kind === "server" ? [] : [...event.userIds],
    kind: event.kind,
    payload: event,
    serverId: event.kind === "server" ? event.serverId : null,
  };
}

export function canReceiveChatEvent(
  event: ChatEvent,
  userId: string,
  serverIds: ReadonlySet<string>,
) {
  return event.kind === "server"
    ? serverIds.has(event.serverId)
    : event.userIds.includes(userId);
}

export function canOpenChatEventConnection(
  currentCount: number,
  limit: number,
) {
  return currentCount < limit;
}

export function takePendingLocalEventIds(
  localEventVersions: Map<string, number>,
  afterEventId: bigint,
  limit = 100,
) {
  const pendingIds: bigint[] = [];

  for (const id of localEventVersions.keys()) {
    const eventId = BigInt(id);
    if (eventId <= afterEventId) {
      localEventVersions.delete(id);
    } else if (pendingIds.length < limit) {
      pendingIds.push(eventId);
    }
  }

  return pendingIds;
}

export function shouldReplayLocalChatEvent(
  publishedSubscriptionVersion: number | undefined,
  currentSubscriptionVersion: number,
) {
  return (
    publishedSubscriptionVersion === undefined ||
    publishedSubscriptionVersion !== currentSubscriptionVersion
  );
}

function emitChatEvent(event: ChatEvent) {
  for (const subscription of streamState.subscriptions.values()) {
    if (
      !canReceiveChatEvent(event, subscription.userId, subscription.serverIds)
    ) {
      continue;
    }

    try {
      subscription.listener(toClientChatEvent(event, subscription.userId));
    } catch (error) {
      console.error("Failed to deliver chat event", error);
    }
  }
}

async function pollChatEvents(db: ChatEventDatabase) {
  if (streamState.isPolling || streamState.subscriptions.size === 0) return;
  streamState.isPolling = true;

  try {
    if (streamState.lastEventId === undefined) {
      streamState.lastEventId =
        (
          await db.chatEvent.findFirst({
            orderBy: { id: "desc" },
            select: { id: true },
          })
        )?.id ?? 0n;
      return;
    }

    const audienceIds = [
      ...new Set(
        [...streamState.subscriptions.values()].map(
          (subscription) => subscription.userId,
        ),
      ),
    ];
    const serverIds = [
      ...new Set(
        [...streamState.subscriptions.values()].flatMap((subscription) => [
          ...subscription.serverIds,
        ]),
      ),
    ];
    let hasMoreEvents = true;
    while (hasMoreEvents) {
      const lastEventId = streamState.lastEventId;
      if (lastEventId === undefined) break;
      const localEventIds = takePendingLocalEventIds(
        streamState.localEventVersions,
        lastEventId,
      );
      const events: Array<{ id: bigint; payload: unknown }> =
        await db.chatEvent.findMany({
          where: {
            id: { gt: lastEventId },
            OR: [
              { audienceIds: { hasSome: audienceIds } },
              ...(serverIds.length > 0
                ? [{ serverId: { in: serverIds } }]
                : []),
              ...(localEventIds.length > 0
                ? [{ id: { in: localEventIds } }]
                : []),
            ],
          },
          orderBy: { id: "asc" },
          select: { id: true, payload: true },
          take: 100,
        });

      for (const event of events) {
        streamState.lastEventId = event.id;
        const eventId = event.id.toString();
        const publishedSubscriptionVersion =
          streamState.localEventVersions.get(eventId);
        streamState.localEventVersions.delete(eventId);
        if (
          shouldReplayLocalChatEvent(
            publishedSubscriptionVersion,
            streamState.subscriptionVersion,
          )
        ) {
          emitChatEvent(event.payload as ChatEvent);
        }
      }
      hasMoreEvents = events.length === 100;
    }
  } catch (error) {
    console.error("Failed to poll chat events", error);
  } finally {
    streamState.isPolling = false;
  }
}

export function subscribeToChatEvents(
  db: ChatEventDatabase,
  subscription: ChatEventSubscription,
) {
  streamState.subscriptions.set(subscription.listener, subscription);
  streamState.subscriptionVersion += 1;
  if (!streamState.pollTimer) {
    void pollChatEvents(db);
    streamState.pollTimer = setInterval(() => void pollChatEvents(db), 500);
  }

  return () => {
    if (streamState.subscriptions.delete(subscription.listener)) {
      streamState.subscriptionVersion += 1;
    }
    if (streamState.subscriptions.size > 0) return;

    clearInterval(streamState.pollTimer);
    streamState.pollTimer = undefined;
    streamState.lastEventId = undefined;
    streamState.localEventVersions.clear();
  };
}

async function cleanupExpiredEvents(db: ChatEventDatabase) {
  const now = Date.now();
  if (now < nextCleanupAt) return;

  nextCleanupAt = now + 60 * 60 * 1000;
  try {
    await db.chatEvent.deleteMany({
      where: { createdAt: { lt: new Date(now - 60 * 60 * 1000) } },
    });
  } catch {
    nextCleanupAt = 0;
  }
}

export async function publishChatEvent(
  db: ChatEventDatabase,
  event: ChatEvent,
) {
  const publishedSubscriptionVersion = streamState.subscriptionVersion;
  const hadLocalSubscribers = streamState.subscriptions.size > 0;
  emitChatEvent(event);

  try {
    const record = getChatEventRecord(event);

    // Serialize allocation and commit so the polling cursor cannot skip a late
    // commit with a smaller ID. Keep this transaction limited to the event row.
    // ponytail: one global writer lock; use a dedicated ordered broker if event
    // throughput exceeds what this short transaction can sustain.
    const createdEvent = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(1163281236, 1)::text`;
      return tx.chatEvent.create({
        data: {
          audienceIds: record.audienceIds,
          kind: record.kind,
          payload: record.payload,
          serverId: record.serverId,
        },
        select: { id: true },
      });
    });
    if (hadLocalSubscribers) {
      streamState.localEventVersions.set(
        createdEvent.id.toString(),
        publishedSubscriptionVersion,
      );
    }
    void cleanupExpiredEvents(db);
  } catch (error) {
    console.error("Failed to publish chat event", error);
  }
}
