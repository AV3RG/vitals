import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // The page's security policy refuses data: URLs, so never inline fonts.
  build: { assetsInlineLimit: 0 },
  // `npm run dev` talks to a running vitals binary.
  server: { proxy: { "/api": "http://127.0.0.1:40300" } },
});
