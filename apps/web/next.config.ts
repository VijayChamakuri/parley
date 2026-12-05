import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Load the repo-root .env so NEXT_PUBLIC_GATEWAY_URL works without a second
// .env file in apps/web. Variables already set in the shell win.
const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace package that ships TypeScript source.
  transpilePackages: ["@parley/shared"],
  // The repo-root AGENTS.md is the only agent guide; stop next dev writing one here.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
