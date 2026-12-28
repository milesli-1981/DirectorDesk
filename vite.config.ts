import { defineConfig, loadEnv } from "vite";
import { layoutAi } from "./server/layoutAi";
import react from "@vitejs/plugin-react";

export default defineConfig(({mode}) => ({
  plugins: [react(),layoutAi({...loadEnv(mode,process.cwd(),"DIRECTOR_AI_"),...process.env})],
  server: {
    port: 4173,
  },
}));
