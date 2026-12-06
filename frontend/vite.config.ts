import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const target = process.env.API_TARGET ?? "http://localhost:3000";

/**
 * Two kinds of console come out of this build:
 *
 *  - live (default): calls the interlock API. Same-origin in development (Vite proxies /api to
 *    API_TARGET) and in the Docker image; on Vercel, the origin in VITE_API_URL.
 *  - demo: no API at all. The interlock (engine, simulated PLC, hash-chained journal) runs inside
 *    the page; see src/demo/backend.ts. Built with `--mode demo`, and automatically on Vercel when
 *    VITE_API_URL is not set, so a deployment without a backend shows a working, clearly labelled
 *    demo instead of a console stuck on NO LINK.
 */
export default defineConfig(({ command, mode }) => {
  const apiUrl = loadEnv(mode, process.cwd(), "VITE_").VITE_API_URL?.trim() || undefined;
  const onVercel = command === "build" && !!process.env.VERCEL;
  if (mode === "demo" && apiUrl)
    throw new Error(`--mode demo runs the interlock in the browser, but VITE_API_URL is also set ("${apiUrl}"). Unset one of them.`);
  if (onVercel && apiUrl) checkApiUrl(apiUrl);
  const demo = mode === "demo" || (onVercel && !apiUrl);

  if (command === "build")
    console.info(
      demo
        ? "[interlock] Building the DEMO console: the interlock runs in the browser. Set VITE_API_URL to build a console for a real API."
        : `[interlock] Building the live console for ${apiUrl ?? "a same-origin API"}.`,
    );

  return {
    plugins: [react()],
    define: { __DEMO__: JSON.stringify(demo) },
    server: {
      port: 5173,
      // Same-origin in development: the console calls /api and Vite forwards it.
      proxy: demo ? undefined : { "/api": { target, changeOrigin: true }, "/health": { target } },
    },
  };
});

/**
 * On Vercel the console has no API of its own: every call goes to VITE_API_URL, which is baked in at
 * build time. A URL the browser cannot use would deploy a console that can only ever show NO LINK, so
 * it is refused here with the fix spelled out.
 */
function checkApiUrl(raw: string) {
  const fix = "Set VITE_API_URL in the Vercel project (Settings → Environment Variables) to the interlock API's public origin, e.g. https://interlock-api.example.com, or remove it to deploy the in-browser demo; then redeploy.";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`VITE_API_URL "${raw}" is not a URL. ${fix}`);
  }
  if (url.protocol !== "https:")
    throw new Error(`VITE_API_URL must use https://, got "${raw}". The console is served over https and browsers block plain-http calls from it.`);
  if (url.pathname !== "/" || url.search || url.hash)
    throw new Error(`VITE_API_URL must be the API's origin without a path (the console adds /api/... itself): use ${url.origin}`);
}
