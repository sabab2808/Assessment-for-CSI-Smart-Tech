import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "factory-http-"));
process.env.DB_PATH = join(dir, "http.sqlite");
process.env.AUTO_ACK = "true";
const [{ app }, { db }] = await Promise.all([
  import("../src/index.js"),
  import("../src/infra/database.js"),
]);
beforeAll(async () => {
  await app.ready();
});
afterAll(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Fastify API integration", () => {
  it("validates payloads and reports missing junctions", async () => {
    expect(
      (await app.inject({ method: "GET", url: "/health" })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/telemetry/events",
          payload: { event_id: "bad" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "GET", url: "/api/junctions/missing" }))
        .statusCode,
    ).toBe(404);
    const invalid = await app.inject({
      method: "POST",
      url: "/api/junctions",
      payload: {
        id: "invalid",
        name: "Invalid",
        min_green_ms: 100,
        max_green_ms: 10,
      },
    });
    expect(invalid.statusCode).toBe(400);
    const invalidGroups = await app.inject({
      method: "POST",
      url: "/api/junctions",
      payload: {
        id: "invalid-groups",
        name: "Invalid groups",
        phase_groups: { NS: ["NORTH"], EW: ["SOUTH"] },
      },
    });
    expect(invalidGroups.statusCode).toBe(400);
  });

  it("creates a junction, processes commands, and persists filtered history", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/junctions",
      payload: {
        id: "integration-j",
        name: "Integration",
        phase_groups: { NS: ["NORTH", "EAST"], EW: ["SOUTH", "WEST"] },
      },
    });
    expect(created.statusCode).toBe(201);
    const arrival = {
      event_id: "integration-arrival",
      junction_id: "integration-j",
      direction: "EAST",
      vehicle_id: "truck-1",
      vehicle_type: "TRUCK",
      event_type: "VEHICLE_ARRIVED",
      sequence_no: 1,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/telemetry/events",
          payload: arrival,
        })
      ).json().status,
    ).toBe("accepted");
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/telemetry/events",
          payload: arrival,
        })
      ).json().status,
    ).toBe("duplicate");
    const manual = await app.inject({
      method: "POST",
      url: "/api/junctions/integration-j/commands",
      payload: {
        type: "MANUAL_GREEN_REQUEST",
        direction: "EAST",
        command_id: "manual-1",
      },
    });
    expect(manual.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/junctions/integration-j/commands",
          payload: {
            type: "MANUAL_GREEN_REQUEST",
            direction: "EAST",
            command_id: "manual-1",
          },
        })
      ).json().status,
    ).toBe("duplicate");
    expect(
      (
        db
          .prepare("SELECT COUNT(*) AS n FROM commands WHERE junction_id=?")
          .get("integration-j") as { n: number }
      ).n,
    ).toBe(1);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/junctions/integration-j/commands",
          payload: { type: "RETURN_TO_AUTOMATIC" },
        })
      ).statusCode,
    ).toBe(200);
    const history = await app.inject({
      method: "GET",
      url: "/api/junctions/integration-j/history?event_type=VEHICLE_ARRIVED&direction=EAST&limit=10",
    });
    expect(history.statusCode).toBe(200);
    expect(history.json()).toHaveLength(1);
  });

  it("keeps exact queue counts under a concurrent HTTP burst", async () => {
    const requests = Array.from({ length: 50 }, (_, i) =>
      app.inject({
        method: "POST",
        url: "/api/telemetry/events",
        payload: {
          event_id: `burst-${i}`,
          junction_id: "integration-j",
          direction: (["NORTH", "SOUTH", "EAST", "WEST"] as const)[i % 4],
          vehicle_id: `burst-v-${i}`,
          vehicle_type: "EMPLOYEE_VEHICLE",
          event_type: "VEHICLE_ARRIVED",
          sequence_no: 1,
        },
      }),
    );
    const responses = await Promise.all(requests);
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    const snapshot = (
      await app.inject({ method: "GET", url: "/api/junctions/integration-j" })
    ).json();
    expect(
      Object.values(snapshot.queues).reduce(
        (sum: number, value: any) => sum + value,
        0,
      ),
    ).toBe(51);
  });
});
