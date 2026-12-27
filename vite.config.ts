import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { offlineApp } from "./pwa/plugin.ts";

/** Later builds always have a higher number: the UTC time as YYYYMMDDHHMM. */
const build = Number(new Date().toISOString().replace(/\D/g, "").slice(0, 12));
const enabled = process.env.SPLITWISER_OFFLINE_APP !== "off";
const look = process.env.SPLITWISER_LOOK === "ledger" ? "ledger" : "postcard";

export default defineConfig(({ command }) => ({
  // Clerk's Vercel integration provides the conventional NEXT_PUBLIC_ key.
  // Keep VITE_ support for a local override without exposing server secrets.
  envPrefix: ["VITE_", "NEXT_PUBLIC_"],
  // A built app reads the number from its page (src/appBuild.ts), so files keep their names between releases.
  define: { __APP_BUILD__: command === "build" ? 0 : build, __OFFLINE_APP__: enabled, __LOOK__: JSON.stringify(look) },
  plugins: [react(), offlineApp({ build, enabled, look }), {
    name: "build-number",
    transformIndexHtml: () => [{ tag: "meta", attrs: { name: "fairshare-build", content: String(build) }, injectTo: "head" }],
  }],
}));
