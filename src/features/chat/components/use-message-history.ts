"use client";

import {
  useLayoutEffect,
  useRef,
  type RefObject,
  type WheelEvent,
  type TouchEvent,
  type KeyboardEvent,
} from "react";

const HISTORY_EDGE_PX = 80;

// Fetch only in response to upward scrolling, never merely because the list is short.
export function useMessageHistory({
  containerRef,
  conversationKey,
  pageCount,
  hasNextPage,
  isFetching,
  fetchNextPage,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  conversationKey: string | null;
  pageCount: number;
  hasNextPage: boolean;
  isFetching: boolean;
  fetchNextPage: () => Promise<{ isError: boolean }>;
}) {
  const previousTop = useRef(0);
  const pending = useRef<{
    key: string | null;
    pageCount: number;
    height: number;
    top: number;
    focusedElement: Element | null;
  } | null>(null);
  const inFlight = useRef<typeof pending.current>(null);
  const queuedViewport = useRef<HTMLDivElement | null>(null);
  const touchY = useRef<number | undefined>(undefined);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useLayoutEffect(() => {
    previousTop.current = 0;
    pending.current = null;
    inFlight.current = null;
    queuedViewport.current = null;
    return () => clearTimeout(scrollTimer.current);
  }, [conversationKey]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    const anchor = pending.current;
    if (
      element &&
      anchor?.key === conversationKey &&
      anchor.pageCount !== pageCount
    ) {
      // Once the user moves into the composer, keep their current position.
      if (
        document.activeElement === anchor.focusedElement ||
        !document.activeElement?.closest("[data-chat-composer]")
      ) {
        element.scrollTop = anchor.top + element.scrollHeight - anchor.height;
      }
      previousTop.current = element.scrollTop;
      pending.current = null;
    }
  }, [containerRef, conversationKey, pageCount]);

  const loadOlder = async () => {
    const element = containerRef.current;
    if (!element || !hasNextPage || inFlight.current) return;
    if (isFetching) {
      queuedViewport.current = element;
      return;
    }
    clearTimeout(scrollTimer.current);
    const anchor = {
      key: conversationKey,
      pageCount,
      height: element.scrollHeight,
      top: element.scrollTop,
      focusedElement: document.activeElement,
    };
    pending.current = anchor;
    inFlight.current = anchor;
    try {
      const result = await fetchNextPage();
      if (result.isError && pending.current === anchor) pending.current = null;
    } catch (error) {
      if (pending.current === anchor) pending.current = null;
      // Query errors are exposed by the observer. Surface unexpected rejections too.
      reportError(error);
    } finally {
      if (inFlight.current === anchor) inFlight.current = null;
    }
  };

  // A background refresh must finish before fetching another page of the same query.
  const currentLoadOlder = useRef(loadOlder);
  useLayoutEffect(() => {
    currentLoadOlder.current = loadOlder;
    const queued = queuedViewport.current;
    if (!queued || isFetching) return;
    queuedViewport.current = null;
    if (
      queued === containerRef.current &&
      queued.scrollTop <= HISTORY_EDGE_PX
    ) {
      void loadOlder();
    }
  });

  return {
    loadOlder,
    handleWheel: (event: WheelEvent<HTMLDivElement>) => {
      if (
        event.deltaY < 0 &&
        event.currentTarget.scrollTop <= HISTORY_EDGE_PX
      ) {
        void loadOlder();
      }
    },
    handleTouchStart: (event: TouchEvent<HTMLDivElement>) => {
      touchY.current = event.touches[0]?.clientY;
    },
    handleTouchMove: (event: TouchEvent<HTMLDivElement>) => {
      const y = event.touches[0]?.clientY;
      if (
        y !== undefined &&
        touchY.current !== undefined &&
        y > touchY.current &&
        event.currentTarget.scrollTop <= HISTORY_EDGE_PX
      ) {
        void loadOlder();
      }
      touchY.current = y;
    },
    handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (
        event.target === event.currentTarget &&
        ["ArrowUp", "PageUp", "Home"].includes(event.key) &&
        event.currentTarget.scrollTop <= HISTORY_EDGE_PX
      ) {
        event.preventDefault();
        void loadOlder();
      }
    },
    handleScroll: () => {
      const element = containerRef.current;
      if (!element) return;
      const top = element.scrollTop;
      if (top > HISTORY_EDGE_PX) queuedViewport.current = null;
      if (pending.current?.key === conversationKey) {
        pending.current.top = top;
      }
      const movingUp = top < previousTop.current;
      previousTop.current = top;
      clearTimeout(scrollTimer.current);
      if (movingUp && top <= HISTORY_EDGE_PX) {
        const focusedElement = document.activeElement;
        // Wheel/touch/keyboard gestures load immediately. Defer a bare scroll
        // event so focusing the composer does not start a history request.
        scrollTimer.current = setTimeout(() => {
          if (
            element.scrollTop <= HISTORY_EDGE_PX &&
            (document.activeElement === focusedElement ||
              !document.activeElement?.closest("[data-chat-composer]"))
          ) {
            void currentLoadOlder.current();
          }
        }, 150);
      }
    },
  };
}
