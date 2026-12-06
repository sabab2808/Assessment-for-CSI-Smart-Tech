import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const target = process.env.API_TARGET ?? "http://localhost:3000";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Same-origin in development: the console calls /api and Vite forwards it.
    proxy: { "/api": { target, changeOrigin: true }, "/health": { target } },
  },
});
