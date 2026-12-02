import type { MessageCursor } from "./message-page";

// A busy conversation needs one fresh snapshot after a burst, including events
// that arrive while the previous snapshot is still being fetched.
export function createRefreshBatch(delayMs = 250) {
  const pending = new Map<string, () => Promise<void>>();
  const running = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    timer ??= setTimeout(() => {
      timer = undefined;
      for (const [key, refresh] of pending) {
        if (running.has(key)) continue;
        running.add(key);
        pending.delete(key);
        void refresh()
          .catch(() => undefined)
          .finally(() => {
            running.delete(key);
            if (pending.has(key)) schedule();
          });
      }
    }, delayMs);
  }
  return {
    add(key: string, refresh: () => Promise<void>) {
      pending.set(key, refresh);
      if (!running.has(key)) schedule();
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}

// Serialize requests for the same message so a late edit cannot undo a delete.
export function createMessageEventQueue() {
  const pending = new Map<string, Promise<void>>();
  return (key: string, handle: () => Promise<void>) => {
    const previous = pending.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(handle);
    pending.set(key, next);
    const cleanup = () => {
      if (pending.get(key) === next) pending.delete(key);
    };
    void next.then(cleanup, cleanup);
    return next;
  };
}

export function updateMessagePages<
  M extends MessageCursor,
  P extends { messages: M[] },
>(pages: P[], message: M, change: "created" | "updated"): P[] {
  let found = false;
  const updated = pages.map((page) => {
    if (!page.messages.some(({ id }) => id === message.id)) return page;
    found = true;
    return {
      ...page,
      messages: page.messages.map((item) =>
        item.id === message.id ? message : item,
      ),
    };
  });
  if (found) return updated;
  const first = pages[0];
  if (change !== "created" || !first) return pages;
  return [
    {
      ...first,
      messages: [...first.messages, message].sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ),
    },
    ...pages.slice(1),
  ];
}
