import { fileURLToPath } from "node:url";
import { buildApp } from "./http/app.js";

const staticDir = fileURLToPath(new URL("../../frontend/dist", import.meta.url));

const { app } = await buildApp({
  logger: true,
  tickMs: Number(process.env.TICK_MS ?? 200),
  staticDir,
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: process.env.HOST ?? "0.0.0.0" });

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    app.log.info(`${signal} received, closing`);
    void app.close().then(() => process.exit(0));
  });
