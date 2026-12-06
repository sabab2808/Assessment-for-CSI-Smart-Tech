import { describe, expect, it } from "vitest";
import { steadyClock } from "../src/infra/clock.js";

describe("steady clock", () => {
  it("keeps timers running at the real rate when the system clock is changed", () => {
    let wall = 1_700_000_000_000;
    let mono = 50;
    const now = steadyClock(
      () => wall,
      () => mono,
    );
    expect(now()).toBe(1_700_000_000_000);

    mono += 5_000; // 5 s pass
    expect(now()).toBe(1_700_000_005_000);

    wall -= 3_600_000; // someone sets the clock back an hour
    mono += 300; // ... and an ACK timeout window keeps elapsing
    expect(now()).toBe(1_700_000_005_300);

    wall += 7_200_000; // or two hours forward: a yellow must not be cut short
    mono += 100;
    expect(now()).toBe(1_700_000_005_400);
  });

  it("never goes backwards and returns whole milliseconds", () => {
    const now = steadyClock();
    let last = now();
    for (let i = 0; i < 1000; i++) {
      const t = now();
      expect(Number.isInteger(t)).toBe(true);
      expect(t).toBeGreaterThanOrEqual(last);
      last = t;
    }
  });
});
