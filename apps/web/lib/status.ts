import { execFileSync } from "node:child_process";

// The public /status page (M6): gateway readiness, draining, the active call
// count, and when bench and load reports were last committed. Counts and dates
// only; no tenant, call or caller data.

export interface GatewayStatus {
  reachable: boolean;
  ready: boolean;
  draining: boolean;
  activeCalls: number | null;
}

/** Read the gateway's /readyz. Never throws. */
export async function gatewayStatus(
  gatewayUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<GatewayStatus> {
  try {
    const res = await fetcher(`${gatewayUrl.replace(/\/$/, "")}/readyz`, {
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    const body = (await res.json()) as {
      service?: unknown;
      draining?: unknown;
      active_calls?: unknown;
    };
    if (body.service !== "parley-gateway")
      return { reachable: false, ready: false, draining: false, activeCalls: null };
    return {
      reachable: true,
      ready: res.ok,
      draining: body.draining === true,
      activeCalls: typeof body.active_calls === "number" ? body.active_calls : null,
    };
  } catch {
    return { reachable: false, ready: false, draining: false, activeCalls: null };
  }
}

/** Date (YYYY-MM-DD) of the last commit that touched files matching a results pattern. */
export function lastCommittedDate(pattern: string, run = gitLog): string | null {
  const out = run(["log", "-1", "--format=%cs", "--", `:(top,glob)${pattern}`]).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(out) ? out : null;
}

function gitLog(args: string[]): string {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
  } catch {
    return "";
  }
}

export const BENCH_REPORTS = "results/m4-bench-*.json";
export const LOAD_REPORTS = "results/m6-load-*.json";
