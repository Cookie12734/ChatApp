import {
  connect,
  type NatsConnection,
  type Subscription,
} from "@nats-io/transport-node";
import type { ChatEvent } from "./chat-events";

function subject(kind: "user" | "server", id: string) {
  return `connect.chat.${kind}.${Buffer.from(id).toString("base64url")}`;
}

type Listener = {
  event: (event: ChatEvent, frame: Uint8Array) => void;
  disconnect: () => void;
};

/** One broker subscription per active subject on this application instance. */
export function createChatBroker(connection: NatsConnection) {
  const topics = new Map<
    string,
    { listeners: Set<Listener>; sub: Subscription }
  >();
  const clients = new Set<Listener>();
  let pendingFlush: Promise<void> | undefined;
  function flush() {
    // All SUB/PUB commands issued in this turn share one acknowledgement.
    return (pendingFlush ??= new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        pendingFlush = undefined;
        void connection.flush().then(resolve, reject);
      });
    }));
  }
  void connection.closed().then(() => {
    for (const client of clients) client.disconnect();
  });

  function join(name: string, client: Listener) {
    let topic = topics.get(name);
    if (!topic) {
      const listeners = new Set<Listener>();
      const sub = connection.subscribe(name, {
        callback(error, message) {
          if (error) {
            for (const listener of listeners) listener.disconnect();
            return;
          }
          const event = message.json<ChatEvent>();
          const frame = Buffer.from(
            `event: chat\ndata: ${JSON.stringify(event)}\n\n`,
          );
          for (const listener of listeners) {
            try {
              listener.event(event, frame);
            } catch {
              listener.disconnect();
            }
          }
        },
      });
      topic = { listeners, sub };
      topics.set(name, topic);
    }
    topic.listeners.add(client);
  }

  return {
    async publish(event: ChatEvent) {
      const payload = JSON.stringify(event);
      if (event.kind === "server") {
        connection.publish(subject("server", event.serverId), payload);
      } else {
        for (const id of new Set(event.userIds)) {
          // A roster change only needs this recipient. Avoid copying the entire
          // member list into every user's notification.
          connection.publish(
            subject("user", id),
            event.kind === "server-state"
              ? JSON.stringify({ ...event, userIds: [id] })
              : payload,
          );
        }
      }
      await flush();
    },
    async subscribe(
      userId: string,
      servers: ReadonlySet<string>,
      client: Listener,
    ) {
      const names = [
        subject("user", userId),
        ...Array.from(servers, (id) => subject("server", id)),
      ];
      const unsubscribe = () => {
        clients.delete(client);
        for (const name of names) {
          const topic = topics.get(name);
          if (!topic?.listeners.delete(client) || topic.listeners.size)
            continue;
          topic.sub.unsubscribe();
          topics.delete(name);
        }
      };
      clients.add(client);
      try {
        for (const name of names) join(name, client);
        // SSE opens (and the browser refetches) after subscriptions are live.
        await flush();
        return unsubscribe;
      } catch (error) {
        unsubscribe();
        throw error;
      }
    },
  };
}

const shared = globalThis as typeof globalThis & {
  natsChatBroker?: Promise<ReturnType<typeof createChatBroker>>;
};

export function getChatBroker(servers: string) {
  return (shared.natsChatBroker ??= connect({
    servers: servers.split(",").map((s) => s.trim()),
    token: process.env.CHAT_NATS_TOKEN,
    tls: process.env.CHAT_NATS_TLS === "true" ? {} : undefined,
    reconnect: false,
    timeout: 3000,
    pingInterval: 10000,
    maxPingOut: 2,
  })
    .then((connection) => {
      void connection.closed().then(() => {
        shared.natsChatBroker = undefined;
      });
      return createChatBroker(connection);
    })
    .catch((error) => {
      shared.natsChatBroker = undefined;
      throw error;
    }));
}
