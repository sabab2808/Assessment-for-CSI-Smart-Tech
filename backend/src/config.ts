/**
 * Server settings, read once at startup from the environment. A bad value stops
 * the process with a clear message rather than letting it run half-configured:
 * TICK_MS=0, for example, would switch off the ticker that fires ACK timeouts.
 */
export interface ServerConfig {
  port: number;
  host: string;
  /** scheduler / timeout tick; every stage deadline is checked this often */
  tickMs: number;
  /** exact browser origins allowed to call the API; undefined = any origin (development) */
  corsOrigins?: string[];
}

export class ConfigError extends Error {}

export function readConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  const int = (name: string, fallback: number, min: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new ConfigError(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
    return n;
  };
  return {
    port: int("PORT", 3000, 1, 65_535),
    host: env.HOST?.trim() || "0.0.0.0",
    tickMs: int("TICK_MS", 200, 10, 1_000),
    corsOrigins: parseOrigins(env.CORS_ORIGINS),
  };
}

/** "https://a.vercel.app, https://b.example/" -> ["https://a.vercel.app", "https://b.example"] */
export function parseOrigins(raw: string | undefined): string[] | undefined {
  const items = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!items.length) return undefined;
  return items.map((item) => {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new ConfigError(`CORS_ORIGINS: "${item}" is not a URL (expected something like https://my-console.vercel.app)`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new ConfigError(`CORS_ORIGINS: "${item}" must start with https:// or http://`);
    if (url.pathname !== "/" || url.search || url.hash)
      throw new ConfigError(`CORS_ORIGINS: "${item}" must be an origin only, without a path (use ${url.origin})`);
    return url.origin;
  });
}
