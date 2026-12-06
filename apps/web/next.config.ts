import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Load the repo-root .env so NEXT_PUBLIC_GATEWAY_URL works without a second
// .env file in apps/web. Variables already set in the shell win.
const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
process.env.RECORDINGS_DIR = resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
  process.env.RECORDINGS_DIR || "./data/recordings",
);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace packages that ship TypeScript source.
  transpilePackages: ["@parley/shared", "@parley/db", "@parley/recordings"],
  // The Postgres driver runs on the server only; keep it out of the bundle.
  serverExternalPackages: ["postgres"],
  // The repo-root AGENTS.md is the only agent guide; stop next dev writing one here.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
