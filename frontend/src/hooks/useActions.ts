import { useCallback, useRef, useState } from "react";
import { ApiError } from "../api/client";

export interface ActionNote {
  key: string;
  ok: boolean;
  status: number;
  code?: string;
  text: string;
  at: number;
}

/**
 * Tracks in-flight requests per button so each control can show its own
 * "sending" state, and keeps the last response for each control.
 */
export function useActions(onError: (e: ApiError, key: string) => void) {
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, ActionNote>>({});
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const run = useCallback(
    async <T,>(key: string, fn: () => Promise<{ status: number; data: T }>, describe: (data: T, status: number) => string) => {
      setPending((p) => ({ ...p, [key]: true }));
      try {
        const r = await fn();
        setNotes((n) => ({ ...n, [key]: { key, ok: true, status: r.status, text: describe(r.data, r.status), at: Date.now() } }));
        return r.data;
      } catch (e) {
        const err = e instanceof ApiError ? e : new ApiError(0, "CLIENT_ERROR", String(e));
        setNotes((n) => ({ ...n, [key]: { key, ok: false, status: err.status, code: err.code, text: err.message, at: Date.now() } }));
        onErrorRef.current(err, key);
        return undefined;
      } finally {
        setPending((p) => ({ ...p, [key]: false }));
      }
    },
    [],
  );

  /** Forget the last responses, e.g. when the operator switches junction. */
  const reset = useCallback(() => setNotes({}), []);

  return { pending, notes, run, reset };
}
