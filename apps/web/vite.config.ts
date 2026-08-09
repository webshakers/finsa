import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const rootEnvironment = loadEnv(mode, "../..", "");
  const apiPort = rootEnvironment.PORT || "3100";
  const apiTarget = `http://127.0.0.1:${apiPort}`;

  return {
    plugins: [react()],
    server: {
      proxy: { "/api": apiTarget, "/health": apiTarget },
    },
  };
});
