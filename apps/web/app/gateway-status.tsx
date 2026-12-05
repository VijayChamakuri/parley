"use client";

import { useEffect, useState } from "react";

type CheckState = "checking" | "ok" | "down";

const CHECKS = [
  { path: "/healthz", label: "Gateway process" },
  { path: "/readyz", label: "Gateway database" },
] as const;

const POLL_MS = 5000;

async function probe(url: string): Promise<CheckState> {
  try {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(3000) });
    if (!res.ok) return "down";
    // Make sure it is Parley answering, not another server on the same port.
    const body = (await res.json()) as { service?: unknown };
    return body.service === "parley-gateway" ? "ok" : "down";
  } catch {
    return "down";
  }
}

export function GatewayStatus({ gatewayUrl }: { gatewayUrl: string }) {
  const [states, setStates] = useState<Record<string, CheckState>>({});
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const results = await Promise.all(CHECKS.map((c) => probe(`${gatewayUrl}${c.path}`)));
      if (cancelled) return;
      setStates(Object.fromEntries(CHECKS.map((c, i) => [c.path, results[i] ?? "down"])));
      setCheckedAt(new Date());
    };
    void run();
    const timer = setInterval(run, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [gatewayUrl]);

  return (
    <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
      <h2 className="text-sm font-medium text-zinc-500 dark:text-zinc-400">
        Gateway status <span className="font-mono">{gatewayUrl}</span>
      </h2>
      <ul className="mt-4 flex flex-col gap-3">
        {CHECKS.map((c) => (
          <li key={c.path} className="flex items-center justify-between gap-4">
            <span>
              {c.label} <span className="font-mono text-xs text-zinc-500">{c.path}</span>
            </span>
            <StatusBadge state={states[c.path] ?? "checking"} />
          </li>
        ))}
      </ul>
      <p className="mt-4 text-xs text-zinc-500" aria-live="polite">
        {checkedAt ? `Last checked ${checkedAt.toLocaleTimeString()}` : "Checking..."}
      </p>
    </section>
  );
}

function StatusBadge({ state }: { state: CheckState }) {
  const styles: Record<CheckState, string> = {
    checking: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
    ok: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
    down: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  };
  const text: Record<CheckState, string> = { checking: "checking", ok: "ok", down: "down" };
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-sm font-medium ${styles[state]}`}>
      {text[state]}
    </span>
  );
}
