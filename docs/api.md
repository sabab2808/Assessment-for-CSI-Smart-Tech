# HTTP API

Base URL: `http://localhost:3000`. JSON is used for request and response bodies. Errors use `{ "error": { "code": "...", "message": "..." } }`.

| Method | Path                                                                                   | Description                                                         |
| ------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| GET    | `/health`                                                                              | Process health                                                      |
| GET    | `/api/junctions`                                                                       | State snapshots                                                     |
| GET    | `/api/junctions/{id}`                                                                  | One snapshot                                                        |
| POST   | `/api/junctions`                                                                       | Create a junction from an ID/name and optional timing configuration |
| POST   | `/api/telemetry/events`                                                                | Ingest an arrival or clearance event                                |
| POST   | `/api/junctions/{id}/commands`                                                         | Request manual green or return to automatic                         |
| POST   | `/api/controller/ack`                                                                  | Report ACK, NACK, or OFFLINE for a pending command                  |
| GET    | `/api/junctions/{id}/history?event_type=&direction=&mode=&from=&to=&limit=100&cursor=` | Filtered append-only audit events                                   |
| GET    | `/api/junctions/{id}/stream`                                                           | SSE state snapshots                                                 |
| POST   | `/api/junctions/{id}/tick`                                                             | Manually request a scheduler tick (also ticked by server loop)      |

Telemetry body:

```json
{
  "event_id": "evt-0001",
  "junction_id": "junction-a",
  "direction": "EAST",
  "vehicle_id": "truck-12",
  "vehicle_type": "TRUCK",
  "event_type": "VEHICLE_ARRIVED",
  "sequence_no": 1,
  "timestamp": 1765000000000
}
```

Command bodies:

```json
{"type":"MANUAL_GREEN_REQUEST","direction":"EAST","ttl_ms":30000,"operator_id":"operator-1","command_id":"op-req-1"}
{"type":"RETURN_TO_AUTOMATIC","operator_id":"operator-1","command_id":"op-req-2"}
```

Controller acknowledgement body: `{"junction_id":"junction-a","command_id":"...","result":"ACK"}`. NACK and OFFLINE enter DEGRADED; `DELAYED_ACK` accepts an optional `delay_ms` and can arrive late, in which case the stale command is audited and ignored.
