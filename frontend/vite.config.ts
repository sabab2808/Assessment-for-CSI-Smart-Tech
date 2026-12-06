import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const target = process.env.API_TARGET ?? "http://localhost:3000";

export default defineConfig(({ command, mode }) => {
  if (command === "build" && process.env.VERCEL) checkApiUrl(loadEnv(mode, process.cwd(), "VITE_").VITE_API_URL);
  return {
    plugins: [react()],
    server: {
      port: 5173,
      // Same-origin in development: the console calls /api and Vite forwards it.
      proxy: { "/api": { target, changeOrigin: true }, "/health": { target } },
    },
  };
});

/**
 * On Vercel the console has no API of its own: every call goes to VITE_API_URL, which is baked in at
 * build time. A build without a usable URL would deploy a console that can only ever show NO LINK, so
 * it is refused here with the fix spelled out.
 */
function checkApiUrl(raw: string | undefined) {
  const fix = "Set VITE_API_URL in the Vercel project (Settings → Environment Variables) to the interlock API's public origin, e.g. https://interlock-api.example.com, then redeploy.";
  if (!raw) throw new Error(`VITE_API_URL is not set. ${fix}`);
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
