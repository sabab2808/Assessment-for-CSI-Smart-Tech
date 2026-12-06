/**
 * The interlock running inside the page, for a console deployed without a server (the Vercel demo).
 *
 * This is the backend's own code, not a mock: the same engine and safety guard, per-junction actor,
 * simulated PLC, application service and REST route table (backend/src/http/api.ts) the server runs.
 * Only the storage differs: an in-memory store with the same contract as the SQLite one, saved to
 * sessionStorage so a reload goes through the same restart recovery as the server (RECOVER → all-red).
 *
 * Loaded with a dynamic import, and only in a demo build (__DEMO__), so a console built for a real
 * API does not contain it.
 */
import { MemoryStore } from "../../../backend/src/infra/memory-store.js";
import { sha256Hex } from "../../../backend/src/infra/sha256.js";
import { steadyClock } from "../../../backend/src/infra/clock.js";
import { InterlockService } from "../../../backend/src/application/service.js";
import { createApi, dispatch, type ApiReply } from "../../../backend/src/http/api.js";

const STORAGE_KEY = "interlock-demo-v1";
const SAVE_DELAY_MS = 1_000;

export interface DemoBackend {
  /** One API call, answered exactly as the server would answer it (status and JSON body). */
  request(method: string, path: string, body?: unknown): Promise<ApiReply>;
  /** Live view of one junction: called now and after every committed change. Returns unsubscribe. */
  watch(id: string, push: (view: unknown) => void): () => void;
  /** Forget the saved demo state and start again from a fresh junction. */
  reset(): void;
}

/** What crosses the boundary is copied through JSON, as it would be over the network. */
const wire = <T,>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null; // storage disabled by the browser: the demo still runs, it just isn't kept across reloads
  }
}

function load(s: Storage | null): unknown {
  try {
    const raw = s?.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined; // unreadable save: start fresh
  }
}

export async function startDemo(): Promise<DemoBackend> {
  const s = storage();
  let saving = !!s;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: MemoryStore | undefined;
  const clock = steadyClock();
  const onError = (e: unknown) => console.error("Interlock demo:", e);

  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!saving || !s || !current) return;
    try {
      s.setItem(STORAGE_KEY, JSON.stringify(current.toJSON()));
    } catch (e) {
      // Over the storage quota (a long session with a large journal). Keep running, stop saving, and drop
      // the older save so a reload starts fresh instead of silently going back in time.
      saving = false;
      s.removeItem(STORAGE_KEY);
      console.warn("Interlock demo: state is too large to keep across reloads; a reload will start fresh.", e);
    }
  };
  const scheduleSave = () => {
    if (saving && timer === undefined) timer = setTimeout(save, SAVE_DELAY_MS);
  };

  /** Restore the junctions and put each through restart recovery, exactly as a server boot does. */
  const boot = async (data: unknown) => {
    const store = new MemoryStore({ hash: sha256Hex, data, onChange: scheduleSave });
    const service = new InterlockService(store, clock, onError);
    current = store;
    try {
      await service.boot(true);
    } catch (e) {
      service.close();
      throw e;
    }
    return { store, service };
  };

  let booted: Awaited<ReturnType<typeof boot>>;
  try {
    booted = await boot(load(s));
  } catch (e) {
    // A save this version cannot use. Start from a fresh junction rather than leave the console dead.
    console.warn("Interlock demo: saved state could not be restored; starting fresh.", e);
    s?.removeItem(STORAGE_KEY);
    booted = await boot(undefined);
  }
  const { store, service } = booted;
  service.startTicker(200);
  const api = createApi({ service, store, clock, onError });

  window.addEventListener("pagehide", save);

  return {
    async request(method, path, body) {
      try {
        const r = await dispatch(api.routes, method, path, wire(body));
        return { status: r.status, body: wire(r.body) };
      } catch (e) {
        console.error("Interlock demo:", e);
        return { status: 500, body: { error: { code: "INTERNAL_ERROR", message: "Internal server error" } } };
      }
    },
    watch(id, push) {
      return api.watch(id, (view) => push(wire(view)));
    },
    reset() {
      saving = false;
      clearTimeout(timer);
      service.close();
      api.close();
      s?.removeItem(STORAGE_KEY);
      window.location.reload();
    },
  };
}
