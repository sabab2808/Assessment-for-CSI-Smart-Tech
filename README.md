<div align="center">

# Factory Floor Traffic & Bay Interlock System

**A safety-first interlock for the internal traffic junctions of a manufacturing plant**

<sub>CSI Smart Tech · backend assessment V3</sub>

<br>

[![Node.js ≥ 22.13](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.13-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript 5](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Fastify 5](https://img.shields.io/badge/Fastify-5-000000?style=flat-square&logo=fastify&logoColor=white)](https://fastify.dev)
[![SQLite via node:sqlite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![React 19](https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev)
[![Vite 6](https://img.shields.io/badge/Vite-6-646CFF?style=flat-square&logo=vite&logoColor=white)](https://vite.dev)
[![Tested with Vitest](https://img.shields.io/badge/tested%20with-Vitest-6E9F18?style=flat-square&logo=vitest&logoColor=white)](https://vitest.dev)

**[Quick start](#quick-start)** &nbsp;·&nbsp;
**[Architecture](#1-architecture--concurrency-strategy)** &nbsp;·&nbsp;
**[Scheduling](#2-scheduling--state-machine)** &nbsp;·&nbsp;
**[Recovery](#3-crash-recovery-protocol)** &nbsp;·&nbsp;
**[Status](#5-implementation-status--next-steps)** &nbsp;·&nbsp;
**[API](docs/api.md)** &nbsp;·&nbsp;
**[Deploying](#deploying)**

<br>

<img src="docs/images/console-overview.png" alt="Operator console, Operate view: junction tabs, the four view tabs, the status strip, Junction A's plan view with confirmed lamps and queued vehicles, and the traffic simulation and manual override panels" width="100%">

<sub>The Operate view during automatic control. A lit lamp is what the controller confirmed; a caret is what the server commanded.</sub>

</div>

<br>

Forklifts, trucks, employee vehicles and emergency vehicles report arrivals and clearances at the plant's internal junctions. The server:

- decides which phase gets green;
- drives a simulated PLC through the mandatory clearance sequence;
- fails safe to all-red whenever it cannot confirm what the lamps are showing.

Every decision is persisted to SQLite and written to a tamper-evident audit log.

> [!CAUTION]
> This is a prototype. It is **not certified for physical equipment**. Run it against the built-in PLC simulator only.

## At a glance

<table>
<tr>
<td width="33%" valign="top">

**🛡️ Fails safe**

When it can't confirm what the lamps show, the junction commands all-red and waits until the controller confirms it. That covers a NACK, an OFFLINE controller, an ACK timeout, a signal mismatch and a restart.

</td>
<td width="33%" valign="top">

**🧩 Pure domain core**

`decide(state, input, now)` does no I/O and runs no timers. Every proposed state passes the `assertSafe` invariant guard. A 3000-step randomized fuzz test exercises it.

</td>
<td width="33%" valign="top">

**🔒 Serialized per junction**

Each junction has one actor mailbox, and each input is one SQLite transaction. Optimistic versioning protects the state; the database enforces idempotency keys.

</td>
</tr>
<tr>
<td valign="top">

**🧾 Tamper-evident audit**

The `audit_log` is append-only and SHA-256 hash-chained. `GET /history/verify` recomputes the chain and finds any row edited outside the app.

</td>
<td valign="top">

**♻️ Crash-safe restarts**

Every command is stored before it is sent. After a restart, every junction commands all-red and gives no green until its controller confirms it.

</td>
<td valign="top">

**🖥️ Operator console**

An ISA-101-style HMI:
- live plan view, desired vs actual;
- override and PLC panels;
- one-click concurrency stress test;
- filterable journal.

</td>
</tr>
</table>

## Contents

| Get started                                          | Assessment write-up                                                                             | Reference                                             |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [Quick start](#quick-start)                           | [1. Architecture &amp; Concurrency Strategy](#1-architecture--concurrency-strategy)              | [Testing](#testing)                                    |
| [Five-minute walkthrough](#a-five-minute-walkthrough) | [2. Scheduling &amp; State Machine](#2-scheduling--state-machine)                                | [API at a glance](#api-at-a-glance)                    |
| [Console tour](#console-tour)                         | [3. Crash Recovery Protocol](#3-crash-recovery-protocol)                                         | [Scripts &amp; configuration](#scripts--configuration) |
| [Project layout](#project-layout)                     | [4. Assumptions / Questions / Requirement Issues](#4-assumptions--questions--requirement-issues) | [Deploying](#deploying)                                |
|                                                      | [5. Implementation Status &amp; Next Steps](#5-implementation-status--next-steps)                |                                                       |
|                                                      | [6. AI / Tool Usage](#6-ai--tool-usage)                                                          |                                                       |

## Quick start

```bash
npm install
npm run dev          # API on :3000, operator console on :5173
```

Open **[http://localhost:5173](http://localhost:5173)**. It requires **Node.js 22.13 or newer**, for the built-in `node:sqlite` module.

> [!TIP]
> There is no database server to install and no native build step. The first start creates `backend/data/interlock.db` with one junction, `junction-a`.

**No backend at hand?** `npm run dev:demo` starts the console alone on **[http://localhost:5174](http://localhost:5174)**. The interlock then runs inside the browser tab: the same engine, simulated PLC and hash-chained journal, with in-memory storage. The top bar shows `DEMO · IN BROWSER`. This is also what Vercel serves when no API is configured (see [Deploying](#deploying)).

### A five-minute walkthrough

1. **Normal cycle.** Add a truck on EAST while N/S is green. After min green, the plan shows N/S go yellow → all-red → E/W green. Each lamp lights only when the simulated PLC confirms it.
2. **Emergency.** Pick *Emergency* on NORTH. The banner turns amber, the override panel locks, and N/S gets green through the full clearance sequence. Clear the vehicle and the junction returns to automatic.
3. **Fault.** In the *Signals & controller* view, choose NACK. Back in *Operate*, add a vehicle on the red phase. The junction goes to FAIL-SAFE:

   - the desired state is all-red;
   - the lamps still show what the controller refused;
   - the banner counts down to the next retry.

   Switch back to AUTO ACK and watch it recover.
4. **Race.** In the *Stress test* view, press **Run concurrent stress test**. Five requests go out in the same tick. Then seven checks read the result back, among them:

   - no conflicting greens;
   - the duplicate applied once;
   - the stale clear ignored;
   - emergency priority;
   - an intact hash chain.
5. **Audit.** In *Journal & stats*, filter the event journal by type, approach or mode. Click a row for the full record, or press *verify hash chain*.
6. **Restart.** Stop the backend: the console shows NO LINK and disables controls. Start it again; the journal shows `PROCESS_RESTART` → all-red → resume. In the in-browser demo, reloading the page does the same.

## Console tour

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/images/emergency-preemption.png" alt="Operate view during emergency preemption on Junction A: amber banner, emergency vehicle marked E on NORTH, N/S green, manual override buttons locked">
</td>
<td width="50%" valign="top">
<img src="docs/images/signals-and-controller.png" alt="Signals and controller view: commanded vs confirmed signals per approach, scheduler scores broken down by term, the PLC simulator's behaviours and its command log with round-trip times">
</td>
</tr>
<tr>
<td valign="top">

**Operate: emergency preemption.** An emergency vehicle arrives on NORTH:
- the banner turns amber;
- the junction tab shows `EMRG`;
- manual override locks;
- N/S gets green only through yellow and all-red.

The scheduler pauses until the vehicle clears or its 2-minute hold runs out.

</td>
<td valign="top">

**Signals & controller.** Every approach shows its commanded and confirmed state side by side. The scheduler shows both phases' scores broken down by term. The simulated PLC can be switched between six behaviours, and its command log shows each command's status and round-trip time.

</td>
</tr>
<tr>
<td valign="top">
<img src="docs/images/journal-and-stats.png" alt="Journal and stats view: the append-only event journal with event, approach and mode filters and the verify hash chain link, beside last-60-minutes statistics">
</td>
<td valign="top">
<img src="docs/images/stress-test.png" alt="Stress test view: five concurrent requests with their HTTP results, seven passing checks, and the plan view showing the emergency's clearance in progress">
</td>
</tr>
<tr>
<td valign="top">

**Journal & stats.** Every decision lands in the append-only journal, which you can filter by event, approach and mode, page and verify. Here it shows an operator's `RETURN_TO_AUTOMATIC` (MAN→AUTO). Statistics are SQL aggregates over the last 60 minutes.

</td>
<td valign="top">

**Stress test.** One click sends five requests at once: a truck arrival, an emergency, a manual green on the crossing phase, the same truck event again, and an older clear. Seven checks then read the result back. Here the manual request was refused (409 `EMERGENCY_ACTIVE`), the duplicate and the stale clear changed nothing, and the junction is clearing through yellow for the emergency.

</td>
</tr>
</table>

<table>
<tr>
<td valign="top">

**What the console shows**

- **Four views.** *Operate* (plan, traffic, manual override), *Signals & controller* (commanded vs confirmed, PLC simulator, scheduler scores), *Journal & stats*, and *Stress test* (next to the plan). The status strip and alarm banner stay on screen in every view, and a view that needs attention is flagged.
- **Plan view.** A lit lamp is confirmed by the controller (actual), a caret is commanded (desired), and a dashed frame is not yet confirmed.
- **Alarm banner.** It shows the highest-priority condition first, and flags each alarm until it is acknowledged:
  - `NO LINK`;
  - `FAIL-SAFE`, with its reason and the retry countdown;
  - `EMERGENCY PREEMPTION`;
  - `MANUAL OVERRIDE`;
  - `NORMAL`.
- **Panels.**
  - traffic simulation;
  - manual override with a hold time;
  - the simulated PLC with six behaviours and a command log with round-trip times;
  - scheduler scores broken down by term.
- **Concurrent stress test.** Five requests fire in one tick, then seven checks read the result back.
- **Offline handling.** When the link drops:
  - controls are disabled;
  - timers freeze at the last snapshot;
  - a silent stream is detected and replaced;
  - the console reconnects about 1 s after the server is back.
- **Responsive.** Works from 375 px phones up to wide control-room screens.

</td>
<td width="260" valign="top">
<img src="docs/images/mobile.png" alt="The console on a 390 px wide phone: header, status banner, short view tabs, mode tiles and plan view stacked in one column" width="240">
</td>
</tr>
</table>

## Project layout

```text
.
├── backend/
│   ├── src/
│   │   ├── domain/            framework-free state machine
│   │   │   ├── model.ts         types, defaults
│   │   │   ├── engine.ts        the decide() reducer
│   │   │   ├── scoring.ts       phase scores
│   │   │   └── safety.ts        invariant guard (assertSafe)
│   │   ├── application/       JunctionActor (per-junction serial queue),
│   │   │                      InterlockService (boot, ticker, routing), ports (StorePort, ControllerPort)
│   │   ├── infra/             SQLite schema and migrations, InterlockStore (transactional commit,
│   │   │                      audit hash chain, queries), MemoryStore (same contract, for the
│   │   │                      in-browser demo), simulated PLC, steady clock
│   │   ├── http/              api.ts (the REST routes as plain functions), app.ts (Fastify + SSE),
│   │   │                      zod request schemas, JSON view of a junction
│   │   ├── config.ts          environment settings, validated at startup
│   │   └── index.ts           process entry point
│   └── test/                  73 tests (see Testing)
├── frontend/src/              React operator console: plan view, controls, stress test, journal;
│                              demo/ runs the backend in the page when there is no API
├── docs/                      api.md, Postman collection, screenshots
├── Dockerfile                 the API as a container (see Deploying)
└── vercel.json                the console on Vercel (see Deploying)
```

---

## 1. Architecture & Concurrency Strategy

```mermaid
flowchart TB
    console["<b>Operator console</b><br/>React"]
    sensors["<b>Sensors / test tools</b>"]
    http["<b>HTTP layer</b> · Fastify + zod<br/>validates payloads, maps intents to domain inputs,<br/>never accepts raw signal states"]
    service["<b>InterlockService</b><br/>boot · 200 ms ticker · routing"]
    actor["<b>JunctionActor</b><br/>one per junction · serial mailbox"]
    domain["<b>domain/</b> · pure, no I/O<br/>decide() · assertSafe()"]
    db[("<b>SQLite</b><br/>WAL · synchronous = FULL<br/>append-only, hash-chained audit_log")]
    plc["<b>Simulated PLC</b>"]

    console <-->|"REST + SSE"| http
    sensors -->|"REST telemetry"| http
    http --> service --> actor
    actor <-->|"each input"| domain
    actor -->|"one transaction per input"| db
    actor <-->|"commands after commit · ACK / NACK / OFFLINE"| plc
```

Every input for a junction runs through the same pipeline, one at a time:

```mermaid
sequenceDiagram
    participant In as Input
    participant A as JunctionActor
    participant D as Domain
    participant DB as SQLite
    participant PLC as Controller
    participant UI as SSE subscribers
    In->>A: telemetry, operator command, controller response or tick
    A->>D: 1. decide(state, input, now)
    D-->>A: next state, audit entries, commands, passages
    A->>D: 2. assertSafe(prev, next)
    alt invariant violated
        A->>DB: SAFETY_INTERLOCK_BLOCKED audit row only
        A-->>In: 409, state unchanged
    else safe
        A->>DB: 3. commit, one BEGIN IMMEDIATE transaction
        Note over A: 4. swap in-memory state
        A->>PLC: 5. dispatch controller command (only after commit)
        A-->>UI: 6. notify SSE subscribers
    end
```

**Domain separation.** `backend/src/domain` imports nothing from Fastify, SQLite or the clock. `decide(prev, input, now)` returns a `Decision`: the next state plus audit entries, controller commands to send, and vehicle passages to record, all as data. The engine has no timers. Time advances through `TICK` inputs that the service sends every 200 ms (`TICK_MS`), so no request handler ever sleeps, and tests drive the engine with a fake clock.

**One core, two hosts.** The actor reaches storage only through the `StorePort` interface, and the REST API is a table of plain functions (`http/api.ts`): request in, status and JSON body out. The server runs them on Fastify with `InterlockStore` (SQLite). The console's in-browser demo runs the same engine, actor, service and routes in the page, with `MemoryStore` saved to `sessionStorage`. A contract test plays one scripted session through both. It requires identical responses from each, down to every audit hash.

**Time source.** Every engine timer is the difference between two clock readings: yellow, all-red, min/max green, ACK timeout, override TTL and emergency hold. The service reads time from `infra/clock.ts`, which samples wall-clock time once at boot and then advances it with the monotonic counter. An NTP step or a manual clock change therefore cannot freeze an ACK timeout (clock set back) or cut a yellow short (clock set forward). Readings stay close to wall time, so they can be stored and shown (see item 10 in section 5).

### Race-condition prevention

1. **Per-junction actor.** Every input for a junction (telemetry, operator command, controller response, tick) goes through that junction's promise-chain mailbox and is processed to completion before the next one starts. Junctions do not block each other. Fifty events fired in the same millisecond are applied one at a time, in arrival order (`actor.test.ts` and the HTTP burst test check this).
2. **Atomic commit.** For each input, one `BEGIN IMMEDIATE` transaction writes:

   - the idempotency row;
   - the new state snapshot;
   - the vehicle rows;
   - the controller command;
   - passages and audit rows.

   Either all of them land or none do.
3. **Optimistic version check.** `UPDATE junction_state … WHERE version = ?` refuses a stale writer, for example a second process on the same file. The actor then reloads from disk instead of overwriting newer state (`VersionConflict`).
4. **Idempotency in the database.** `telemetry_events.event_id` and `operator_commands.command_id` are primary keys written inside the same transaction. A redelivered event returns the original outcome (`status: "duplicate"`) and changes nothing, even after a restart.
5. **Persist before dispatch.** A controller command is stored as `SENT` before it goes to the PLC, so a crash can never leave a command on the wire that the database doesn't know about.
6. **Safety guard.** `assertSafe` checks every proposed state against the hard invariants before commit:

   - no conflicting greens;
   - only GREEN→YELLOW→ALL_RED→GREEN, with GREEN→RED allowed only when entering fail-safe;
   - the phase may only change at ALL_RED→GREEN;
   - absent approaches stay RED.

   A violation is never persisted. It writes a `SAFETY_INTERLOCK_BLOCKED` audit row and returns 409. The guard is a second line of defence behind the engine. The fuzz test runs 3000 random inputs through it without a violation.

### Desired vs actual

The state keeps `desired` (what was commanded) and `actual` (what the controller confirmed) separately. Stage deadlines start only when the controller ACKs, so the yellow interval runs from the time yellow is confirmed lit. The junction enters `DEGRADED` (fail-safe, all-red commanded) when:

- the controller sends NACK or OFFLINE;
- no ACK arrives within `ack_timeout_ms`;
- the reported `actual_signals` differ from the command (`SIGNAL_MISMATCH`).

## 2. Scheduling & State Machine

### Scoring

```text
score(phase) = 10 · N                       N  = vehicles waiting on the phase's approaches
             +  1 · Σ priority              EMERGENCY 100 · TRUCK 30 · FORKLIFT 20 · EMPLOYEE_VEHICLE 10
             + 0.5 · t_oldest (seconds)     longest current wait on the phase
             + (t_oldest ≥ 90 s ? 1000 : 0) starvation bonus
```

All weights are per junction (`weights` in `POST /api/junctions`). Waits are measured from the server's receive time, because device clocks on a factory floor can't be trusted for ordering.

The scheduler acts only when all of these hold:

- the junction is in `AUTOMATIC` mode;
- the current stage is a confirmed `GREEN`;
- no command is awaiting ACK;
- `min_green_ms` (10 s) has passed.

It switches to the other phase if that phase has at least one vehicle waiting and one of these holds, checked in this order:

| Reason          | Condition                                                   |
| --------------- | ----------------------------------------------------------- |
| `QUEUE_EMPTY` | the active phase has nobody waiting                         |
| `MAX_GREEN`   | the active phase has been green for `max_green_ms` (60 s) |
| `STARVATION`  | a vehicle on the waiting phase has waited ≥ 90 s           |
| `SCORE`       | waiting score > active score + hysteresis (10)              |

It never switches toward an empty phase. The hysteresis keeps it from flapping when two scores are close. The console's Scheduler panel shows both scores broken down by term.

### Signal stages (per change)

```mermaid
stateDiagram-v2
    direction LR
    GREEN --> YELLOW: change requested
    YELLOW --> ALL_RED: ≥ 5 s after ACK
    ALL_RED --> GREEN: ≥ 2 s after ACK, other phase
    GREEN --> ALL_RED: fail-safe only
```

Each arrow is one controller command, and its timer starts at the controller's ACK. Fail-safe takes any stage to ALL_RED immediately; from GREEN, that is the only GREEN→RED path.

Yellow is at least 5000 ms and all-red at least 2000 ms. These are floors: `POST /api/junctions` rejects anything shorter. There is no direct GREEN→GREEN, and a junction never shows green on both phases.

### Modes

```mermaid
stateDiagram-v2
    [*] --> DEGRADED: new junction or restart
    state "In service" as service {
        AUTOMATIC --> MANUAL: MANUAL_GREEN_REQUEST
        MANUAL --> AUTOMATIC: TTL expires or RETURN_TO_AUTOMATIC
        AUTOMATIC --> EMERGENCY: EMERGENCY arrives
        MANUAL --> EMERGENCY: EMERGENCY arrives, override suspended
        EMERGENCY --> MANUAL: cleared, override resumes
        EMERGENCY --> AUTOMATIC: cleared or max hold
    }
    service --> DEGRADED: fault
    DEGRADED --> service: all-red ACKed
```

<sub>A fault is a NACK, OFFLINE, ACK timeout or signal mismatch; an active emergency goes back to the front of its queue. Once the controller ACKs all-red, the junction resumes a queued emergency first, then an unexpired override, otherwise automatic. It never leaves DEGRADED on an operator's word.</sub>

| Mode          | Entered when                                                        | Left when                                                                                 |
| ------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `AUTOMATIC` | default; after recovery; manual expiry or return-to-automatic       | operator request, emergency, fault                                                        |
| `MANUAL`    | accepted `MANUAL_GREEN_REQUEST`                                   | TTL expires, `RETURN_TO_AUTOMATIC`, emergency (suspends it), fault                      |
| `EMERGENCY` | an `EMERGENCY` vehicle arrives                                    | it clears, or `max_emergency_hold_ms` (2 min) passes; the next queued emergency follows |
| `DEGRADED`  | NACK, OFFLINE, ACK timeout, signal mismatch, commissioning, restart | the controller ACKs the all-red command                                                   |

### Operator and emergency policies

| Situation                                   | Policy                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Conflicting operator commands               | **Last accepted command wins.** A new `MANUAL_GREEN_REQUEST` replaces the current one. The old one is logged as `MANUAL_OVERRIDE_SUPERSEDED` with both operator ids, and the TTL restarts. If the new phase differs, the junction runs the full clearance sequence. The actor processes every command in arrival order, so "last" is well defined. |
| Duplicate command (same `command_id`)     | Applied once. Repeats return the original outcome, rejections included.                                                                                                                                                                                                                                                                                      |
| Emergency during MANUAL                     | **Emergency wins.** The override is suspended, not discarded. When the emergency ends, the override resumes (`MANUAL_OVERRIDE_RESUMED`) if its TTL has not run out; otherwise the junction returns to AUTOMATIC. The TTL keeps running during the emergency, so an override cannot outlive what the operator asked for.                              |
| Manual request during EMERGENCY or DEGRADED | Rejected with 409 (`EMERGENCY_ACTIVE` / `FAILSAFE_ACTIVE`) and audited as `COMMAND_REJECTED`.                                                                                                                                                                                                                                                          |
| `RETURN_TO_AUTOMATIC` | Depends on the mode: <ul><li>MANUAL: back to AUTOMATIC (202).</li><li>AUTOMATIC: a logged no-op (200).</li><li>During an emergency: cancels a suspended override (202), or is a no-op if there is none.</li><li>DEGRADED: rejected (409), because fail-safe clears only on controller confirmation.</li></ul> |
| Manual override expiry                      | Checked on every tick. When the TTL passes, `MANUAL_OVERRIDE_EXPIRED` is logged and the junction returns to AUTOMATIC. The scheduler then moves from the current phase normally; expiry never forces an abrupt change.                                                                                                                                     |
| Two emergencies                             | First come, first served. Later ones queue (`EMERGENCY_QUEUED`) and are served FIFO as each one clears. An emergency that arrives during fail-safe is queued and served after recovery.                                                                                                                                                                    |
| Emergency that never clears                 | Released after `max_emergency_hold_ms` (`EMERGENCY_MAX_HOLD_REACHED`), so a stuck sensor cannot hold the junction forever.                                                                                                                                                                                                                               |

### Telemetry rules

- **Bad requests.** A malformed payload is rejected with 400 and nothing is written. An unknown junction returns 404. An approach that the junction doesn't have returns 422, for example WEST on a T-junction.
- **Duplicates.** Duplicate `event_id`s are deduplicated in the database and return `status: "duplicate"`.
- **Sequence numbers.** `sequence_no` is tracked per vehicle:

  - an event that is not newer than the last one seen for that vehicle is `STALE` and changes nothing;
  - a clear that arrives before its arrival leaves a tombstone, so the late arrival is ignored (`LATE_ARRIVAL_IGNORED`) instead of creating a phantom vehicle;
  - a newer arrival for a vehicle that is already waiting must agree with what is held for it, as follows.
- **A newer arrival for a waiting vehicle.**

  - Same approach and class: `REPEATED_ARRIVAL`, and only its sequence is refreshed.
  - Another approach or another class: refused with 422 `VEHICLE_CONFLICT` and audited as `TELEMETRY_REJECTED`. The vehicle stays where it is until its `VEHICLE_CLEARED` arrives.

  A conflicting report means a clear was lost or two devices share an id. The server can't tell which report is right. Guessing could move a vehicle off the approach it is really on, or start an emergency preemption from a bad report.
- **Queues.** Queues are always recomputed from the set of vehicles present, so they cannot drift or go negative. The database also enforces `CHECK (queue_* >= 0)`.

## 3. Crash Recovery Protocol

### What is persisted

The database is `backend/data/interlock.db`; override it with `DB_PATH`.

| Table                                          | Contents                                                                                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `junctions`                                  | configuration (approaches, timings, weights)                                                                                                                                |
| `junction_state`                             | mode, stage, phases, desired/actual signals, queue counts, `version`, full JSON snapshot                                                                                  |
| `vehicles_present`                           | one row per waiting vehicle, with last `sequence_no` and arrival time                                                                                                     |
| `controller_commands`                        | every command sent to the PLC with status `SENT / ACKED / NACKED / OFFLINE / TIMED_OUT / SUPERSEDED / ABANDONED` and round-trip time                                      |
| `telemetry_events`, `operator_commands`    | idempotency keys and outcomes (no updates allowed on telemetry)                                                                                                             |
| `vehicle_passages`                           | completed passages, for the wait-time statistics                                                                                                                            |
| `audit_log`                                  | append-only: triggers reject `UPDATE` and `DELETE`; each row carries `prev_hash`/`hash` (SHA-256), so edits made outside the app show up in `GET /history/verify` |
| `controller_profiles`, `schema_migrations` | simulator settings, migration version                                                                                                                                       |

SQLite runs in WAL mode with `synchronous = FULL`, so a committed transaction survives power loss. Each state change is a single transaction (section 1), so after a crash the file holds exactly the last committed decision and never half of one.

### On restart

```mermaid
flowchart TB
    start(["Process starts and loads every junction"])
    abandon["Commands still SENT → ABANDONED"]
    red["DEGRADED · PROCESS_RESTART<br/>command all-red"]
    ack{"all-red<br/>ACKed?"}
    em["EMERGENCY"]
    man["MANUAL"]
    auto["AUTOMATIC"]
    start --> abandon --> red --> ack
    ack -->|"no: retry with backoff"| red
    ack -->|"yes, emergency queued"| em
    ack -->|"yes, override unexpired"| man
    ack -->|"yes, otherwise"| auto
```

The service loads every junction and puts each one through `RECOVER` before it accepts any traffic:

1. A command still marked `SENT` is set to `ABANDONED`. The process that sent it is gone, so its ACK can never be matched, and a late ACK for it is ignored as stale.
2. The junction enters `DEGRADED` with reason `PROCESS_RESTART` and commands **all-red**, whatever it was doing before.
3. Vehicles, emergency queue and unexpired manual override are kept. Stage deadlines from the old process are discarded.
4. Once the controller ACKs all-red, the junction resumes: a queued emergency first, then an unexpired manual override, otherwise automatic.

### Killed mid-transition

The same rule covers every case:

> *We don't know what the lamps show, so command all-red and wait for confirmation.*

| Killed during…                   | What the disk says                          | What recovery does                                                                                                                  |
| --------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| GREEN, nothing pending            | phase X green, confirmed                    | all-red, then resume (X has no right to keep green)                                                                                 |
| YELLOW sent, ACK not yet received | command `SENT`, actual still green        | command abandoned; all-red sent; the lamps go from wherever they are to red                                                         |
| ALL_RED, about to send green      | stage ALL_RED                               | stays red; green only after the new all-red ACK                                                                                     |
| Between commit and dispatch       | command `SENT` but never left the process | same as above: abandoned and replaced, so nothing unrecorded reaches the PLC                                                        |
| During the commit itself          | previous transaction                        | the half-written transaction is rolled back by SQLite; the input was never acknowledged to its sender, who retries with the same id |

A brand-new junction starts the same way (`COMMISSIONING`): it shows red until its controller has confirmed red once. Two tests cover this:

- *recovers a junction killed mid-transition through confirmed all-red* (`actor.test.ts`);
- *reloads every junction from disk and forces each through all-red again* (`http.test.ts`).

> [!NOTE]
> On real hardware the PLC must also fall back to all-red on its own watchdog when it loses the supervisory link. This server cannot guarantee that; see section 4.

## 4. Assumptions / Questions / Requirement Issues

- **Phases.** The brief's invariant puts NORTH+SOUTH in one group and EAST+WEST in the other. Junctions can be configured with 2–4 approaches (for example a T-junction without WEST), but the two groups are fixed. The original `phase_groups` option was removed: letting a client regroup directions could create conflicting greens.
- **Telemetry needs `direction`.** The listed fields don't say which approach a vehicle is on, so `direction` is required, as is `junction_id`. `timestamp` is required too (epoch ms or ISO 8601) and is stored, but waits and ordering use server receive time. Per-vehicle `sequence_no` gives event order.
- **"Never below zero"** is guaranteed by deriving counts from vehicle identities rather than incrementing and decrementing, and by a DB check constraint as a backstop.
- **ACK semantics.** An ACK means "the controller says its outputs now equal this command". It can optionally carry `actual_signals`; if those differ from the command, that is a `SIGNAL_MISMATCH` and the junction fails safe. A NACK keeps the previous `actual`.
- **Fail-safe retries.** In fail-safe, all-red is re-sent with backoff `ack_timeout · 2^(n-1)`, capped at 60 s, until the controller confirms. An operator cannot clear fail-safe by command; only controller confirmation can. This was a deliberate choice; a plant may want a supervised "acknowledge and resume" with a second person.
- **Emergency vehicles are vehicles.** They queue and appear in counts like any other. The emergency preemption ends when that vehicle's `VEHICLE_CLEARED` arrives or when the max hold passes.
- **Server time** drives all timers, from the steady clock described in section 1, so neither device clocks nor changes to the server's own clock can shorten a clearance interval. Multi-instance deployment is out of scope: one process owns a database file, and the version check guards against a second writer.
- **Bay interlocks and AGVs.** The title mentions bay interlocks but the scope section only describes junction traffic. Bay door and dock interlocks are not modeled; they would be another actor type using the same pattern.
- **Questions I would ask the plant:**
  - Should an operator be allowed to force all-red (a "stop all" button) from any mode?
  - When an emergency arrives on the phase that is already green, should it hold that green or let normal scheduling continue? Today the scheduler pauses and the max-hold timer starts at once.
  - Who may cancel fail-safe, and does it need two people?

## 5. Implementation Status & Next Steps

Safety and data consistency came before feature count. Where a gap could not be closed properly within the prototype, it is listed below with its impact rather than patched over.

### Done

| Area                         | What is in place                                                                                                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Domain engine**      | All four modes, clearance sequencing, scoring with starvation and hysteresis, emergency FIFO arbitration, manual override with TTL, supersede and resume, and fail-safe with backoff and recovery. |
| **Safety guard**       | Hard-invariant guard on every commit; 3000-step randomized fuzz test.                                                                                                                              |
| **Persistence**        | SQLite with versioned migrations, transactional commits, optimistic locking, DB-level idempotency, append-only and hash-chained audit log, restart recovery.                                       |
| **Time and telemetry** | Timers that ignore system clock changes (steady clock), and refusal of contradictory vehicle reports (`VEHICLE_CONFLICT`) so queues and audit log never disagree.                                |
| **API** | REST API as specified, plus: <ul><li>SSE live stream with a visible heartbeat;</li><li>batch telemetry;</li><li>history filters with cursor paging and facets;</li><li>audit verification;</li><li>controller command log;</li><li>throughput statistics.</li></ul> |
| **PLC simulator**      | Six behaviours per junction: AUTO_ACK, DELAYED_ACK, NACK, OFFLINE, STUCK, MANUAL.                                                                                                                  |
| **Operator console** | <ul><li>Live plan view (lit lamp = actual, caret = desired, dashed frame = unconfirmed) and alarm banner.</li><li>Traffic, override and controller panels with pending/disabled states.</li><li>One-click concurrent stress test that verifies its own results.</li><li>Filterable journal and junction creation.</li><li>Offline handling: all controls disabled, timers frozen at the last snapshot instead of counting on, a silent stream detected and replaced, reconnection about 1 s after the server is back.</li><li>Responsive from 375 px to wide control-room screens.</li></ul> |
| **Deployment** | <ul><li>A Docker image for the API: non-root, database on a volume, health check, clean shutdown.</li><li>`vercel.json` for the console. With `VITE_API_URL` set it builds the live console (and refuses a plain-http or path URL); without it, the in-browser demo.</li><li>A CORS allowlist.</li><li>Settings validated at startup.</li></ul> |
| **Tests**              | 73 automated tests (`npm test`); see [Testing](#testing).                                                                                                                                         |

### Remaining items and known limitations

Ordered by safety impact first, then data consistency, then the rest.

| #  | Item                                         | Status                                 | Impact                                                                                                                                                                                                                                                                              | Mitigation today / why deferred                                                                                                                                                                                                                                           |
| -- | -------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | **PLC-side watchdog**                  | Not implemented (the PLC is simulated) | If this server dies or hangs, real lamps would hold their last state, which could be green.                                                                                                                                                                                         | Restart recovery forces all-red before anything else (section 3). The fallback to all-red when the supervisory link stops must live in the controller itself; no server can guarantee it.                                                                                 |
| 2  | **Storage failure while running**      | Fails closed in software only          | If SQLite cannot write (disk full, I/O error), a junction keeps its last committed state. Inputs return 500, ticks cannot advance a stage, and no further commands are sent. A yellow that is lit stays lit until the PLC watchdog (item 1) acts. `/health` still answers `ok`. | Deliberate: sending an all-red that was never recorded would break persist-before-dispatch and leave a gap in the audit log. Next: report storage health on `/health`, and stop the PLC heartbeat after a failed commit so the controller's own watchdog takes over.    |
| 3  | **Fail-safe skips yellow**             | By design                              | Entering fail-safe from GREEN commands all-red at once (the only GREEN→RED path), so drivers get no yellow warning.                                                                                                                                                                | Once the controller can't be trusted, the priority is red as fast as possible. A plant that wants yellow first would change one transition in `engine.ts` and in the guard. This is an open question for the plant (section 4).                                         |
| 4  | **Lost `VEHICLE_CLEARED`**           | No presence timeout                    | A vehicle whose clear never arrives stays queued. Its phase keeps getting green time, and its growing wait feeds the starvation bonus. If the same vehicle later reports from another approach, it is refused (`VEHICLE_CONFLICT`) rather than moved.                             | Re-sending the clear fixes it (it is idempotent). An emergency that never clears is released after `max_emergency_hold_ms`. A presence timeout, or an audited operator "remove vehicle" command, is under Next; both need the plant to decide who may remove a vehicle. |
| 5  | **Very late arrivals**                 | Bounded                                | A clear that arrives before its arrival is remembered for 15 min (`departed_retention_ms`, `model.ts`). An arrival delayed longer than that creates a phantom vehicle (see item 4).                                                                                             | The memory stays bounded, and 15 min is far beyond any realistic delay on a plant network.                                                                                                                                                                                |
| 6  | **No authentication or authorization** | Not implemented                        | `operator_id` is self-declared. Anyone who can reach the port can send telemetry, operator commands or controller ACKs. `CORS_ORIGINS` stops other websites from driving the API through a visitor's browser, but CORS does nothing against scripts.                            | Out of scope for the prototype: run it on an isolated network, or publicly only as a demo of the simulator. Without `CORS_ORIGINS` any origin is allowed, and the server warns about it at startup in production. AuthN/RBAC is under Next.                             |
| 7  | **Single process per database**        | By design                              | A second server on the same file would run its own ticker. The version check makes the losing writer reload instead of overwriting, but nothing elects a leader, so the two would keep conflicting.                                                                                 | Run one process per database file: one container per volume, never autoscaled (see [Deploying](#deploying)). PostgreSQL with row or advisory locks is the path to several nodes.                                                                                           |
| 8  | **Live view freshness**                | Bounded                                | If the live stream dies without an error (half-open connection), the console notices within 12 s and switches to polling. Until then it shows the last state it received.                                                                                                           | The server pings every 5 s. A full server outage is caught sooner by the junction-list poll (≤ 2.5 s): the console then shows NO LINK, disables controls and freezes its timers.                                                                                         |
| 9  | **Simulator ACK bookkeeping**          | Simulator only                         | A manual ACK from the console updates the simulated lamp outputs before the ACK reaches the junction's queue. If a newer command overtakes it, the simulator can briefly show outputs the engine never confirmed.                                                                   | The engine still treats the overtaken ACK as stale and ignores it. Only the simulator's own record of its lamps is affected, until the next command it applies. A real adapter would read lamp state from the controller.                                                 |
| 10 | **Steady-clock drift**                 | Accepted                               | Timers are unaffected, but stored and displayed timestamps can drift from wall time by however much the OS has corrected its clock since boot.                                                                                                                                      | Reset at every restart. Timestamps are for audit and display. Ordering uses the actor queue and the audit row id, never wall time.                                                                                                                                        |
| 11 | **Audit retention**                    | Grows forever                          | `audit_log`, `telemetry_events` and `controller_commands` are never pruned; triggers block `DELETE` on the audit log.                                                                                                                                                       | Fine for a prototype. Production needs archive-and-rotate that keeps the hash chain verifiable, for example a signed checkpoint row per archived segment.                                                                                                                 |
| 12 | **Field protocols**                    | Not implemented                        | The PLC is simulated in-process.                                                                                                                                                                                                                                                    | The `ControllerPort` interface is the seam for a real adapter.                                                                                                                                                                                                          |
| 13 | **Statistics**                         | Partial                                | Computed with SQL on every request.                                                                                                                                                                                                                                                 | Fine for one plant. Years of history would need pre-aggregated tables.                                                                                                                                                                                                    |
| 14 | **Test coverage**                      | Partial                                | There are no automated UI tests; the console was checked by hand in a browser, including server stop/start. Load testing stops at the 50-request burst test and the console's stress test, with no long soak run.                                                                   | The safety logic lives in the backend, where it is unit-, fuzz- and end-to-end-tested. The console only displays state and forwards intents.                                                                                                                              |
| 15 | **Bay / dock interlocks**              | Not modelled                           | Named in the title, but not described in the scope (section 4).                                                                                                                                                                                                                     | They would be another actor type using the same pattern.                                                                                                                                                                                                                  |
| 16 | **In-browser demo**                    | Demo only, by design                   | Each tab runs its own interlock: nothing is shared between tabs or visitors. State lives in `sessionStorage`, so it is gone when the tab closes, and saving stops (a reload then starts fresh) if a long session outgrows the browser's ~5 MB quota. Browsers throttle timers in background tabs. The simulated PLC's answers then arrive late, ACK timeouts fire and the junction goes to fail-safe until the tab is back in front. | The demo shows the engine; it is not a deployment. The failure direction is the safe one (all-red). Its storage keeps the SQLite store's contract (idempotency, version check, hash chain), proven by the contract test, but not its durability: no disk, no WAL. |

### Next

In order:

1. Real controller adapter (Modbus/TCP or OPC UA) with a PLC-side watchdog and actual-signal read-back independent of ACKs (items 1, 12).
2. Storage health on `/health`, and dropping the PLC heartbeat after a failed commit (item 2).
3. AuthN/RBAC: operators request overrides, supervisors clear fail-safe and remove vehicles; signed audit entries per user (items 4, 6).
4. Presence timeout or an audited "remove vehicle" command (item 4).
5. MQTT ingestion for sensors (the bonus transport), feeding the same actor with the same idempotency.
6. PostgreSQL for multi-node deployment, with `SELECT … FOR UPDATE` or advisory locks as the serialization point (item 7).
7. Audit archiving with signed checkpoints (item 11).
8. Browser tests for the console (Playwright) and a traffic generator for soak tests (item 14).
9. Bay/dock interlock actors; alarm shelving and an alarm history in the UI.

## 6. AI / Tool Usage

> [!IMPORTANT]
> At first I've designed some of the interfaces myself. Then I've used Claude Code for the backend and frontend integration. After that once it's done, I've done the testing part by using Codex and Copilot. 

- [X] **Claude Code (Anthropic)** was used for the second pass: a gap analysis against the brief;

  restructuring the backend into domain / application / infra / http layers;

  the SQLite schema, migrations, hash-chained audit log and crash recovery;

  the simulated PLC and the test suite;

  redesigning the console as an ISA-101-style HMI;

  these docs.
- [X] **OpenAI Codex** was used for testing purpose
- [X] All code was reviewed, run and tested locally, with `npm test`, `npm run build` and manual browser checks of every scenario in the console. No hardware safety claim is made: this is a prototype and is **not certified for physical equipment**.

---

## Testing

```bash
npm test             # 73 backend tests (Vitest)
```

| Suite                                            | Tests | What it covers                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ----: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`engine.test.ts`](backend/test/engine.test.ts) |    34 | The `decide` reducer, with a fake clock: commissioning and recovery · clearance sequence and timings · desired vs actual supervision · telemetry ordering and conflicts · scoring and switching · emergency preemption · operator commands · a 3000-step randomized invariant fuzz.                                      |
| [`http.test.ts`](backend/test/http.test.ts)     |    18 | End to end through Fastify and SQLite: validation and safety floors · T-junction commissioning · idempotency and a 50-request burst · `VEHICLE_CONFLICT` · operator commands and the controller · history paging and stats · the concurrent stress scenario · SSE stream and ping · CORS allowlist · restart recovery. |
| [`actor.test.ts`](backend/test/actor.test.ts)   |     8 | The actor and the store together: serialization of 50 concurrent events · deduplication · persist-before-dispatch · append-only, tamper-evident audit log · `queue >= 0` in the schema · optimistic version conflicts · recovery mid-transition.                                                                          |
| [`memory-store.test.ts`](backend/test/memory-store.test.ts) |     8 | The in-browser demo's parts against the server's: one scripted session through `MemoryStore` and through SQLite must give identical API responses, audit hashes included · the pure-JS SHA-256 against `node:crypto` · save/restore and restart recovery · tamper detection · all-or-nothing commits · in-process routing. |
| [`config.test.ts`](backend/test/config.test.ts) |     3 | Startup settings: defaults, CORS origin normalisation, refusal of invalid values.                                                                                                                                                                                                                                                 |
| [`clock.test.ts`](backend/test/clock.test.ts)   |     2 | The steady clock: timers keep the real rate when the system clock changes, and time never goes backwards.                                                                                                                                                                                                                         |

> [!NOTE]
> The console has no automated UI tests yet (section 5, item 14). The safety logic lives in the backend, where it is tested; the console only displays state and forwards intents.

## API at a glance

| Method          | Endpoint                              | Purpose                                                              |
| --------------- | ------------------------------------- | -------------------------------------------------------------------- |
| `GET`         | `/health`                           | Liveness and junction count                                          |
| `GET`         | `/api/junctions`                    | All junctions (views)                                                |
| `POST`        | `/api/junctions`                    | Create and configure a junction                                      |
| `GET`         | `/api/junctions/:id`                | One junction view                                                    |
| `GET`         | `/api/junctions/:id/stream`         | Server-sent events: the view on every change                         |
| `POST`        | `/api/telemetry/events`             | Vehicle arrival / clearance, single or batch                         |
| `POST`        | `/api/junctions/:id/commands`       | `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`                    |
| `POST`        | `/api/controller/ack`               | Controller response: `ACK`, `NACK`, `OFFLINE`, `DELAYED_ACK` |
| `GET` `PUT` | `/api/junctions/:id/controller`     | Simulated PLC behaviour, pending command, command log                |
| `GET`         | `/api/junctions/:id/history`        | Filterable, paged, append-only audit log                             |
| `GET`         | `/api/junctions/:id/history/facets` | Event types present, with counts                                     |
| `GET`         | `/api/junctions/:id/history/verify` | Recompute the audit hash chain                                       |
| `GET`         | `/api/junctions/:id/stats`          | Throughput, waits, controller latency (SQL aggregates)               |
| `POST`        | `/api/junctions/:id/tick`           | Run one scheduler tick now (development aid)                         |

Request and response bodies, status codes and every telemetry outcome are documented in [`docs/api.md`](docs/api.md). A ready-made Postman collection is in [`docs/factory-interlock.postman_collection.json`](docs/factory-interlock.postman_collection.json).

## Scripts & configuration

```bash
npm install
npm run dev            # backend (tsx watch, :3000) + Vite (:5173) with /api proxied
npm run dev:demo       # console only (:5174), interlock running in the browser
npm test               # 73 backend tests
npm run build          # typecheck + build both packages
npm start              # serve the built console and API from :3000
npm run seed           # create the database and junction-a without starting the server
npm run db:reset -w backend   # delete backend/data/
```

| Variable         | Default                                                        | Purpose                                                                                                          |
| ---------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PORT`         | `3000`                                                       | API port                                                                                                         |
| `HOST`         | `0.0.0.0`                                                    | API bind address                                                                                                 |
| `DB_PATH`      | `<cwd>/data/interlock.db` (`/data/interlock.db` in Docker) | SQLite file                                                                                                      |
| `TICK_MS`      | `200`                                                        | scheduler / timeout tick, 10–1000 ms                                                                            |
| `CORS_ORIGINS` | any origin                                                     | comma-separated browser origins allowed to call the API, such as the Vercel console's URL. Set it in production. |
| `API_TARGET`   | `http://localhost:3000`                                      | where the Vite dev server proxies `/api`                                                                       |
| `VITE_API_URL` | same origin                                                    | API origin baked into a console build. On Vercel: set → live console for that API; unset → in-browser demo ([`frontend/.env.example`](frontend/.env.example)) |

The API checks its settings at startup (`backend/src/config.ts`) and refuses to start on an invalid value. `TICK_MS=0`, for example, would switch off ACK timeouts.

## Deploying

Vercel serves the operator console, but the API can't run there. Vercel functions are short-lived, have no persistent disk, and run as many copies as traffic needs. The interlock needs the opposite on all three counts:

- one always-on process, because the 200 ms ticker is what fires ACK timeouts and stage deadlines;
- a disk for SQLite;
- a single owner for each junction's queue.

So the API ships as a container image that runs on any host with a persistent volume.

A Vercel deployment therefore comes in one of two forms, chosen at build time by `VITE_API_URL`:

| `VITE_API_URL` on Vercel | What gets deployed | Top bar |
| --- | --- | --- |
| set, e.g. `https://interlock-api.example.com` | the live console, talking to your API container | `LINK · SSE` |
| not set | a self-contained **demo**: the interlock runs in each visitor's browser tab, with nothing else to host | `DEMO · IN BROWSER` |

The demo is the backend's own code (engine, safety guard, actor, simulated PLC, route table) with in-memory storage, so it behaves like the server. It is not a deployment of the system: each tab is its own private junction set and nothing is shared or durable (section 5, item 16). A console built for a real API contains no demo code.

```mermaid
flowchart LR
    browser(["Operator's browser"])
    subgraph vercel ["Vercel"]
        console["Static console<br/>frontend/dist"]
    end
    subgraph host ["Any container host"]
        api["API container<br/>Fastify + SQLite<br/><b>exactly one replica</b>"]
        vol[("/data volume")]
        api --- vol
    end
    browser -- "https" --> console
    browser -- "https · REST + SSE" --> api
```

### 1. API (Docker)

```bash
docker build -t interlock-api .
docker run -d --name interlock-api --restart unless-stopped \
  -p 3000:3000 -v interlock-data:/data \
  -e CORS_ORIGINS=https://<your-console>.vercel.app \
  interlock-api
```

- **What's in the image.** Only the compiled API and its production dependencies. It runs as the unprivileged `node` user, reports health on `GET /health`, and closes the database cleanly on `SIGTERM`.
- **Storage.** The database lives in `/data`. Mount a volume there, or every redeploy starts from an empty database.
- **HTTPS.** Serve the API over HTTPS; most hosts terminate TLS for you. The console is served over https, and browsers block plain-http calls from it.
- **Proxies.** Any proxy in front must not buffer `text/event-stream` responses. The API sends `X-Accel-Buffering: no`, and its 5 s ping keeps idle timeouts from closing the stream.
- **First start and restarts.** A fresh volume starts with `junction-a`. A restart reloads every junction and puts it through all-red (section 3).

> [!IMPORTANT]
> **One copy only.** Run **one** container per volume and never autoscale it (section 5, item 7).

### 2. Console (Vercel)

1. Import the repository in Vercel and leave Root Directory at the repository root. `vercel.json` sets the install command, build command and output folder (`frontend/dist`).
2. **Demo only:** deploy as is. The build log says `Building the DEMO console`, and the site works with no API at all.
3. **With the API:** under Settings → Environment Variables, set `VITE_API_URL` to the API's public origin, for example `https://interlock-api.example.com` (https, no path). It is baked in at build time, so redeploy after changing it. If the value is not https or has a path, the build fails and explains why, instead of publishing a console that can only show NO LINK.
4. Add the console's URL to the API's `CORS_ORIGINS` and restart the container. Preview deployments get their own URLs: add the ones you use (comma-separated), or point previews at a separate API.

`vercel.json` also adds long-lived caching for the hashed files in `/assets`. It sets security headers too:

- no framing;
- no MIME sniffing;
- a strict referrer policy;
- no camera, microphone or location.

### 3. Check it

- `https://<api>/health` returns `{"status":"ok",...}`.
- The console's top bar shows the link state:
  - `LINK · SSE` means the live stream works.
  - `LINK · POLLING` means something on the way is blocking or buffering the stream.
  - `NO LINK` usually means a wrong `VITE_API_URL` or a missing `CORS_ORIGINS` entry; the browser console names the CORS error.
  - `DEMO · IN BROWSER` means the build had no `VITE_API_URL`: the console is running its own in-page interlock and is not talking to your API.
- A vehicle added in *Traffic simulation* appears in the queue within a second.

> [!CAUTION]
> The deployed API has no authentication (section 5, item 6): anyone with its URL can drive the simulated junctions. That is fine for a demo of the simulator. Never connect it to real equipment.

---

<div align="center">
<sub>Built for the CSI Smart Tech backend assessment · prototype, not certified for physical equipment · <a href="#factory-floor-traffic--bay-interlock-system">back to top ↑</a></sub>
</div>
