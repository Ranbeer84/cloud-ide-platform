import { useEffect, useRef, useState } from "react";
import type { FsChangeEvent, FsEntryRef } from "@live/shared-types";

/**
 * - `idle`: no URL yet, nothing is connected.
 * - `connecting`: the first connection attempt is in progress.
 * - `open`: connected; events are arriving.
 * - `reconnecting`: the socket dropped; retrying with backoff. Events may be missed meanwhile.
 */
export type FsConnection = "idle" | "connecting" | "open" | "reconnecting";

export interface FsEventHandlers {
  /** Called for every well-formed change the agent reports. */
  readonly onEvent: (event: FsChangeEvent) => void;
  /**
   * Called each time the socket opens *after* it had been open before. Changes
   * made while it was down were not delivered, so re-read whatever you display.
   */
  readonly onReconnected?: () => void;
}

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntryRef(value: unknown): FsEntryRef | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const path = value["path"];
  const kind = value["kind"];
  if (typeof path !== "string" || (kind !== "file" && kind !== "directory")) {
    return undefined;
  }
  return { path, kind };
}

/** Parses one websocket text frame from `/fs/events`. Returns undefined for anything that is not a valid event. */
export function parseFsChangeMessage(raw: string): FsChangeEvent | undefined {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(body)) {
    return undefined;
  }
  const type = body["type"];
  if (type === "create" || type === "update" || type === "delete") {
    const entry = parseEntryRef(body["entry"]);
    return entry === undefined ? undefined : { type, entry };
  }
  if (type === "rename") {
    const from = parseEntryRef(body["from"]);
    const to = parseEntryRef(body["to"]);
    return from === undefined || to === undefined ? undefined : { type, from, to };
  }
  return undefined;
}

/**
 * Subscribes to the sandbox agent's file-change websocket for as long as the
 * component is mounted, reconnecting with backoff (1s, 2s, 4s ... capped at
 * 10s) if it drops. Pass `undefined` while there is no sandbox yet.
 *
 * Handlers are read through a ref, so passing new inline functions on every
 * render does not reconnect the socket; only a change of `url` does.
 */
export function useFsEvents(url: string | undefined, handlers: FsEventHandlers): FsConnection {
  const [connection, setConnection] = useState<FsConnection>("idle");
  const handlersRef = useRef(handlers);

  // Runs after every render, before the connection effect below on mount.
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    if (url === undefined) {
      setConnection("idle");
      return undefined;
    }

    let disposed = false;
    let socket: WebSocket | undefined;
    let retryTimer: number | undefined;
    let retryDelay = RECONNECT_INITIAL_MS;
    let hasBeenOpen = false;

    const connect = (): void => {
      const ws = new WebSocket(url);
      socket = ws;

      ws.onopen = () => {
        retryDelay = RECONNECT_INITIAL_MS;
        const isReconnect = hasBeenOpen;
        hasBeenOpen = true;
        setConnection("open");
        if (isReconnect) {
          handlersRef.current.onReconnected?.();
        }
      };

      ws.onmessage = (message: MessageEvent<unknown>) => {
        if (typeof message.data !== "string") {
          return;
        }
        const event = parseFsChangeMessage(message.data);
        if (event !== undefined) {
          handlersRef.current.onEvent(event);
        }
      };

      // A failed attempt fires onerror and then onclose, so onclose alone drives the retry.
      ws.onclose = () => {
        if (disposed) {
          return;
        }
        setConnection("reconnecting");
        retryTimer = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
      };
    };

    setConnection("connecting");
    connect();

    return () => {
      disposed = true;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
      }
      const current = socket;
      if (current !== undefined) {
        current.onmessage = null;
        current.onclose = null;
        if (current.readyState === WebSocket.CONNECTING) {
          // Closing a socket that is still connecting makes the browser log a warning. React StrictMode does
          // exactly that in development, so wait until it has opened and close it then.
          current.onopen = () => current.close();
        } else {
          current.onopen = null;
          current.close();
        }
      }
    };
  }, [url]);

  return connection;
}