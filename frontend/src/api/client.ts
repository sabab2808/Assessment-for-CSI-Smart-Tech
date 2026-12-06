import type {
  AuditRow,
  ControllerInfo,
  HistoryPage,
  Junction,
  SimulatorProfile,
  Stats,
} from "./types";

const BASE = (import.meta.env.VITE_API_URL ?? "").replace(/\/$/, "");

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
  get offline() {
    return this.status === 0;
  }
}

export interface ApiResult<T> {
  status: number;
  data: T;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "NO_LINK", "Interlock server unreachable");
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(res.status, `HTTP_${res.status}`, text.slice(0, 200) || res.statusText);
  }
  if (!res.ok)
    throw new ApiError(res.status, data?.error?.code ?? `HTTP_${res.status}`, data?.error?.message ?? res.statusText, data);
  return { status: res.status, data: data as T };
}

const qs = (params: Record<string, string | number | undefined | null>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  return q.toString();
};

export interface CommandResponse {
  command_id: string;
  status: "accepted" | "noop" | "duplicate";
  state: Junction;
}

export interface TelemetryResponse {
  event_id: string;
  status: "accepted" | "ignored" | "duplicate" | "rejected";
  outcome?: string;
  state?: Junction;
}

export const api = {
  streamUrl: (id: string) => `${BASE}/api/junctions/${encodeURIComponent(id)}/stream`,
  junctions: () => call<Junction[]>("GET", "/api/junctions"),
  junction: (id: string) => call<Junction>("GET", `/api/junctions/${encodeURIComponent(id)}`),
  createJunction: (body: unknown) => call<Junction>("POST", "/api/junctions", body),
  telemetry: (body: unknown) => call<TelemetryResponse>("POST", "/api/telemetry/events", body),
  command: (id: string, body: unknown) => call<CommandResponse>("POST", `/api/junctions/${encodeURIComponent(id)}/commands`, body),
  ack: (body: unknown) => call<{ status: string; state: Junction }>("POST", "/api/controller/ack", body),
  controller: (id: string) => call<ControllerInfo>("GET", `/api/junctions/${encodeURIComponent(id)}/controller`),
  setController: (id: string, body: Partial<SimulatorProfile>) =>
    call<{ simulator: SimulatorProfile; state: Junction }>("PUT", `/api/junctions/${encodeURIComponent(id)}/controller`, body),
  history: (id: string, params: Record<string, string | number | undefined>) =>
    call<HistoryPage>("GET", `/api/junctions/${encodeURIComponent(id)}/history?${qs(params)}`),
  facets: (id: string) =>
    call<{ total: number; event_types: Array<{ event_type: string; count: number }> }>(
      "GET",
      `/api/junctions/${encodeURIComponent(id)}/history/facets`,
    ),
  verify: (id: string) =>
    call<{ valid: boolean; checked: number; first_invalid_id: number | null }>(
      "GET",
      `/api/junctions/${encodeURIComponent(id)}/history/verify`,
    ),
  stats: (id: string) => call<Stats>("GET", `/api/junctions/${encodeURIComponent(id)}/stats`),
};

export type { AuditRow };
