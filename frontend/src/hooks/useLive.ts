import { useCallback, useEffect, useRef, useState } from "react";
import { DEMO, api } from "../api/client";
import type { Junction } from "../api/types";

export type Transport = "connecting" | "live" | "polling" | "offline";

/** The server pings every 5 s; this long without any message means the stream is dead, not quiet. */
const STREAM_SILENCE_MS = 12_000;

/**
 * Live view of one junction. Primary feed is Server-Sent Events (pushed on every
 * committed change). If the stream drops, it polls every second until the
 * stream is back. Snapshots older than the one on screen are ignored, so a slow
 * HTTP response can never roll the view backwards.
 *
 * A stream can also die without an error: a half-open TCP connection, or a proxy
 * that keeps the browser side open after the server has gone. The browser then
 * reports nothing, so a watchdog treats a stream with no ping for
 * STREAM_SILENCE_MS as dead, falls back to polling and opens a new one. It also
 * reopens a stream the browser has given up on (a non-200 reply closes an
 * EventSource for good).
 *
 * In the in-browser demo there is no network: the page subscribes to the in-page interlock directly,
 * which pushes on every committed change just as the stream does.
 */
export function useLiveJunction(id: string | null) {
  const [junction, setJunction] = useState<Junction | null>(null);
  const [transport, setTransport] = useState<Transport>("connecting");
  const [lastUpdate, setLastUpdate] = useState<number | null>(null);
  const offset = useRef(0);

  const accept = useCallback((j: Junction) => {
    setJunction((prev) => (!prev || prev.id !== j.id || j.version >= prev.version ? j : prev));
    offset.current = j.server_time - Date.now();
    setLastUpdate(Date.now());
  }, []);

  useEffect(() => {
    if (!id) return;
    setJunction(null);
    setTransport("connecting");
    let closed = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    const stopPolling = () => {
      if (poll) clearInterval(poll);
      poll = undefined;
    };
    const startPolling = () => {
      if (poll) return;
      poll = setInterval(async () => {
        try {
          const r = await api.junction(id);
          if (closed) return;
          accept(r.data);
          setTransport((t) => (t === "live" ? t : "polling"));
        } catch {
          if (!closed) setTransport("offline");
        }
      }, 1000);
    };
    const degrade = () => {
      setTransport((t) => (t === "live" || t === "connecting" ? "polling" : t));
      startPolling();
    };

    if (DEMO) {
      let unsubscribe: (() => void) | undefined;
      api
        .watch(id, (j) => {
          if (closed) return;
          accept(j);
          setTransport("live");
        })
        .then((u) => (closed ? u() : (unsubscribe = u)))
        .catch(() => {
          if (!closed) degrade();
        });
      return () => {
        closed = true;
        unsubscribe?.();
        stopPolling();
      };
    }

    let es: EventSource;
    let heardAt = 0;
    const open = () => {
      const s = new EventSource(api.streamUrl(id));
      es = s;
      heardAt = Date.now();
      s.addEventListener("state", (e) => {
        if (closed || es !== s) return;
        heardAt = Date.now();
        accept(JSON.parse((e as MessageEvent).data));
        setTransport("live");
        stopPolling();
      });
      s.addEventListener("ping", () => {
        if (es === s) heardAt = Date.now();
      });
      s.onerror = () => {
        if (!closed && es === s) degrade();
      };
    };
    open();

    const watchdog = setInterval(() => {
      if (closed) return;
      if (es.readyState === EventSource.CLOSED || Date.now() - heardAt > STREAM_SILENCE_MS) {
        es.close();
        degrade();
        open();
      }
    }, 2000);

    return () => {
      closed = true;
      clearInterval(watchdog);
      es.close();
      stopPolling();
    };
  }, [id, accept]);

  /** server clock = Date.now() + offset; used for countdowns so client clock skew doesn't matter */
  const serverNow = useCallback(() => Date.now() + offset.current, []);

  return { junction, transport, lastUpdate, accept, serverNow };
}

/** Junction list for the tab strip, with exponential backoff while the server is down. */
export function useJunctionList() {
  const [list, setList] = useState<Junction[] | null>(null);
  const [online, setOnline] = useState<boolean | null>(null);
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const delay = useRef(2500);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = useCallback(async () => {
    clearTimeout(timer.current);
    try {
      const r = await api.junctions();
      setList(r.data);
      setOnline(true);
      setLastOkAt(Date.now());
      delay.current = 2500;
    } catch {
      setOnline(false);
      delay.current = Math.min(delay.current * 2, 20_000);
    }
    setRetryAt(Date.now() + delay.current);
    timer.current = setTimeout(load, delay.current);
  }, []);

  useEffect(() => {
    void load();
    return () => clearTimeout(timer.current);
  }, [load]);

  return { list, online, lastOkAt, retryAt, reload: load };
}

/** Re-render on an interval, for countdowns. */
export function useTicker(ms = 250) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** Calls fn when `key` changes, at most once per `ms`, plus a trailing call. */
export function useThrottledEffect(fn: () => void, key: unknown, ms: number) {
  const last = useRef(0);
  const trailing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    const wait = last.current + ms - Date.now();
    clearTimeout(trailing.current);
    if (wait <= 0) {
      last.current = Date.now();
      latest.current();
    } else
      trailing.current = setTimeout(() => {
        last.current = Date.now();
        latest.current();
      }, wait);
    return () => clearTimeout(trailing.current);
  }, [key, ms]);
}
