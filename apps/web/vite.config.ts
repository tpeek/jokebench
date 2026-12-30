import { cpSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Connect, type Plugin } from "vite";
import { localVotes } from "../votes/src/local.ts";

const live = process.env.VITE_API === "1";
const outDir = process.env.VITE_OUT ? resolve(process.env.VITE_OUT) : resolve(import.meta.dirname, live ? "dist-live" : "dist");

/** GitHub Pages has no rewrite rules: it serves 404.html for any address that is not a file. */
const pagesRoutes: Plugin = {
  name: "pages-routes",
  apply: "build",
  closeBundle() {
    if (!existsSync(`${outDir}/index.html`)) return;
    // The other pages get files of their own, so that they are not served as "not found".
    for (const name of ["404", "jokes", "top", "stats"]) cpSync(`${outDir}/index.html`, `${outDir}/${name}.html`);
  },
};

/** Saves likes and dislikes on this computer, for `npm run dev` and `npm run preview`. */
const useVotes = ({ middlewares }: { middlewares: Connect.Server }) => void middlewares.use("/vote", localVotes(resolve(import.meta.dirname, "../..")));
const votes: Plugin = { name: "local-votes", configureServer: useVotes, configurePreviewServer: useVotes };

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), pagesRoutes, votes],
  // The server build gets its jokes from the API, so it leaves the static ones out.
  // Tests point VITE_DATA at a folder of fixture jokes.
  publicDir: process.env.VITE_DATA ? resolve(process.env.VITE_DATA) : "public",
  build: { outDir, emptyOutDir: true, copyPublicDir: !live },
  server: { proxy: { "/api": "http://127.0.0.1:8787" } },
});
