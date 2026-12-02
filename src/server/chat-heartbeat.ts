import type { PrismaClient } from "@prisma/client";

type Client = {
  sessionVersion: number;
  serverIds: ReadonlySet<string>;
  expiresAt: number;
  heartbeat: () => void;
  close: () => void;
};

type Database = Pick<PrismaClient, "user">;

export function createChatHeartbeat(db: Database) {
  const users = new Map<string, Set<Client>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let refreshing = false;

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const ids = Array.from(users.keys());
      for (let offset = 0; offset < ids.length; offset += 256) {
        const batch = ids.slice(offset, offset + 256);
        const snapshot = batch.map(
          (id) => [id, [...(users.get(id) ?? [])]] as const,
        );
        try {
          const rows = await db.user.findMany({
            where: { id: { in: batch } },
            select: {
              id: true,
              sessionVersion: true,
              serverMemberships: { select: { serverId: true } },
            },
          });
          const byId = new Map(rows.map((row) => [row.id, row]));
          const present: string[] = [];
          for (const [id, clients] of snapshot) {
            const row = byId.get(id);
            let active = false;
            for (const client of clients) {
              if (!users.get(id)?.has(client)) continue;
              if (
                row?.sessionVersion !== client.sessionVersion ||
                Date.now() >= client.expiresAt ||
                row.serverMemberships.length !== client.serverIds.size ||
                row.serverMemberships.some(
                  (member) => !client.serverIds.has(member.serverId),
                )
              ) {
                client.close();
              } else {
                client.heartbeat();
                active = true;
              }
            }
            if (active) present.push(id);
          }
          if (present.length)
            await db.user.updateMany({
              where: { id: { in: present } },
              data: { lastSeenAt: new Date() },
            });
        } catch {
          console.error("Failed to refresh chat connections");
          for (const [, clients] of snapshot) {
            for (const client of clients) client.close();
          }
        }
      }
    } finally {
      refreshing = false;
    }
  }

  function watch(id: string, client: Client) {
    const clients = users.get(id) ?? new Set<Client>();
    clients.add(client);
    users.set(id, clients);
    timer ??= setInterval(() => void refresh(), 15_000);
    return () => {
      clients.delete(client);
      if (!clients.size && users.get(id) === clients) users.delete(id);
      if (!users.size) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  }
  return { watch, refresh };
}
