import { fileURLToPath } from "node:url";
import { ConfigError, readConfig, type ServerConfig } from "./config.js";
import { buildApp } from "./http/app.js";

let config: ServerConfig;
try {
  config = readConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`Configuration error: ${error.message}`);
  process.exit(1);
}

// Served only if it exists (npm start after npm run build). The Docker image ships the API alone,
// because the console is deployed separately (Vercel).
const staticDir = fileURLToPath(new URL("../../frontend/dist", import.meta.url));

const { app } = await buildApp({
  logger: true,
  tickMs: config.tickMs,
  corsOrigins: config.corsOrigins,
  staticDir,
});

if (!config.corsOrigins && process.env.NODE_ENV === "production")
  app.log.warn("CORS_ORIGINS is not set: any website can call this API from a visitor's browser. Set it to the console's origin.");

await app.listen({ port: config.port, host: config.host });

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    app.log.info(`${signal} received, closing`);
    void app.close().then(() => process.exit(0));
  });
