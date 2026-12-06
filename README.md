# Factory Floor Traffic & Bay Interlock System

Factory traffic control prototype for the CSI Smart Tech assessment. The domain reducer is framework independent; Fastify routes pass mutations to a per-junction serial actor; SQLite persists snapshots and an append-only event history; the React console shows live state and submits operator intents.

## 1. Architecture & Concurrency Strategy

```text
React operator console -- REST / SSE --> Fastify transport
                                           |
                                  JunctionActor (per id)
                                           |
                         decide(state, input, now) reducer
                                           |
                    SQLite WAL snapshot + append-only audit
```

Every junction actor serializes its own commands through a promise chain. Junctions have separate actors. The reducer makes state transitions and emits controller-send effects as data. Persistence uses a SQLite transaction for the junction snapshot, audit entries, and processed-event ID. Writes verify the stored version is the preceding version before saving. SQLite serializes writes globally.

## 2. Scheduling & State Machine

Implemented phases are NS (north/south) and EW (east/west). The default score is `10 x queue count + priority weight sum + 0.1 x oldest wait seconds`; priorities are emergency 100, truck 30, forklift 20, employee vehicle 10. Hysteresis defaults to 10. Min green is observed; max green (60 seconds by default) triggers a change when the other phase has traffic; a nonempty opposing phase waiting 60 seconds receives starvation service. Empty queues never preempt a nonempty phase. A manual request on the other phase follows GREEN -> YELLOW -> ALL_RED -> GREEN. YELLOW and ALL_RED deadlines begin on ACK; an unacknowledged command blocks advancement.

Manual control is rejected while DEGRADED or EMERGENCY. Returning to automatic is a no-op in AUTOMATIC, accepted in MANUAL, and rejected in EMERGENCY/DEGRADED. Manual TTL expiry is tick driven. Emergency arrivals preempt manual/automatic through the same clearance sequence; concurrent emergencies queue FIFO. On clear or max hold, an unexpired manual override resumes, otherwise automatic mode resumes. NACK, OFFLINE, and ACK timeout enter DEGRADED and request all-red.

## 3. Crash Recovery Protocol

Snapshots are stored in `junction_state`; junction configuration in `junctions`; present vehicles in `vehicles_present`; idempotency keys in `processed_events`; operator requests in `commands`; and events in `audit_log`. SQLite runs in WAL mode. Triggers reject updates and deletes from the audit table. On startup, each loaded junction enters DEGRADED with desired ALL_RED and a fresh controller command; stale deadlines and pending commands are discarded. Recovery waits for an ACK that confirms the all-red command, then starts its all-red clearance interval before automatic green can resume. In manual ACK mode, an operator/controller must confirm this command. This is a simulated recovery protocol, not a hardware safety certification.

## 4. Assumptions / Questions / Requirement Issues

- Telemetry requires a `direction` field to associate vehicles with a queue, as the assessment directs.
- Controller deadlines start from ACK time. The demo's automatic ACK mode is on unless `AUTO_ACK=false` is set.
- DEGRADED means controller state is unsafe or unconfirmed; the intended output is all red. Real deployments need a PLC verified fail-safe path and independent interlocks.
- Telemetry `sequence_no` is tracked per vehicle; stale values are audited. Clear-before-arrival leaves a tombstone so late arrivals cannot add phantom vehicles. Timestamp is accepted as epoch milliseconds.
- ACK is modeled as the point actual signals equal the acknowledged desired command. Delayed ACK is scheduler-driven, but real PLC transport and independent actual-signal reporting are not included.
- MQTT integration and bay occupancy interlocks are not included in this traffic-focused prototype.
- Client event dedup, state persistence, and associated audit entries are committed in one SQLite transaction while the junction actor processes the event.

## 5. Implementation Status & Next Steps

**Implemented:** typed reducer and central safety guard; manual and automatic phase transitions; weighted scheduling/starvation and emergency FIFO arbitration; ACK timeout, fail-safe, and boot recovery; SQLite WAL snapshots with optimistic version checks, atomic telemetry dedup/state/audit writes, and append-only triggers; per-junction actors; vehicle sequence ordering and tombstones; idempotent operator commands; ACK/NACK/delayed ACK API; filtered audit history; SSE snapshots; operator console with signal/queue view, arrival/clearance, manual control, ACK/NACK, junction creation, history filters, and a concurrent stress flow.

**Partial / missing:** a real PLC transport and independently reported actual signal telemetry; controller commands are simulated through the ACK API. SSE streams state snapshots while audit entries are fetched from filtered history. This is not certified for physical equipment.

## 6. AI / Tool Usage

Codex was used for scaffolding and implementation. The generated code and assumptions should be reviewed against the assessment before evaluation; run the build and tests in the target Node environment. No hardware safety claim is made.

## Setup and run

Requires Node.js 22.x (the native SQLite binding was verified on Node 22). From the repository root:

```sh
npm install
npm run seed
npm run dev
```

The API listens on `http://localhost:3000`; Vite serves the console on `http://localhost:5173`. `DB_PATH` selects the SQLite file, `PORT` selects the API port, and `AUTO_ACK=false` enables manual ACK mode. `npm test` runs backend unit tests; `npm run build` builds both packages.

## Demo stress flow

Open the console and click **Run concurrent stress test**. It submits truck and emergency arrivals, a manual request, duplicate delivery, and a stale sequence concurrently. Review audit history for accepted, deduplicated, stale, and arbitration outcomes.

## API

- `GET /health`
- `GET /api/junctions`, `GET /api/junctions/:id`
- `POST /api/junctions` with `{id,name,phase_groups?,yellow_ms?,all_red_ms?,min_green_ms?,max_green_ms?,manual_override_ttl_ms?}`. `phase_groups` partitions all four directions into `NS` and `EW` conflict groups.
- `POST /api/telemetry/events` with event ID, junction, direction, vehicle, type, event type, and sequence number
- `POST /api/junctions/:id/commands` with `MANUAL_GREEN_REQUEST` or `RETURN_TO_AUTOMATIC`
- `POST /api/controller/ack` with junction ID, command ID, and `ACK`, `NACK`, or `OFFLINE`
- `GET /api/junctions/:id/history?limit=...`
- `GET /api/junctions/:id/stream` (SSE snapshots)
- `POST /api/junctions/:id/tick`
