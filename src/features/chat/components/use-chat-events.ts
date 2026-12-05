"use client";

import { useEffect, useRef } from "react";
import type { ClientChatEvent } from "~/server/chat-events";

export function useChatEvents({
  enabled = true,
  onEvent,
  onOpen,
  onConnectionChange,
}: {
  enabled?: boolean;
  onEvent: (event: ClientChatEvent) => void;
  onOpen: () => void;
  onConnectionChange: (connected: boolean) => void;
}) {
  const handlers = useRef({ onEvent, onOpen, onConnectionChange });
  handlers.current = { onEvent, onOpen, onConnectionChange };

  useEffect(() => {
    if (!enabled) return;
    const events = new EventSource("/api/chat/events");
    events.onopen = () => {
      handlers.current.onConnectionChange(true);
      handlers.current.onOpen();
    };
    events.onerror = () => handlers.current.onConnectionChange(false);
    events.addEventListener("chat", (event: MessageEvent<string>) => {
      let payload: ClientChatEvent;
      try {
        payload = JSON.parse(event.data) as ClientChatEvent;
      } catch {
        return;
      }
      handlers.current.onEvent(payload);
    });
    return () => {
      events.close();
      handlers.current.onConnectionChange(false);
    };
  }, [enabled]);
}
