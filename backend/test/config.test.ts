import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";

describe("server config", () => {
  it("falls back to development defaults", () => {
    expect(readConfig({})).toEqual({ port: 3000, host: "0.0.0.0", tickMs: 200, corsOrigins: undefined });
  });

  it("normalises CORS origins to exact origins", () => {
    const c = readConfig({ PORT: "8080", CORS_ORIGINS: " https://console.vercel.app/ , http://localhost:5173" });
    expect(c.port).toBe(8080);
    expect(c.corsOrigins).toEqual(["https://console.vercel.app", "http://localhost:5173"]);
  });

  it("refuses values that would leave the server half-configured", () => {
    // without a ticker, ACK timeouts and stage deadlines would never fire
    expect(() => readConfig({ TICK_MS: "0" })).toThrow(ConfigError);
    expect(() => readConfig({ TICK_MS: "fast" })).toThrow(/TICK_MS/);
    expect(() => readConfig({ PORT: "70000" })).toThrow(/PORT/);
    expect(() => readConfig({ CORS_ORIGINS: "console.vercel.app" })).toThrow(/not a URL/);
    expect(() => readConfig({ CORS_ORIGINS: "https://console.vercel.app/api" })).toThrow(/without a path/);
    expect(() => readConfig({ CORS_ORIGINS: "ftp://console.example" })).toThrow(/https/);
  });
});
