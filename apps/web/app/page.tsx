import { GatewayStatus } from "./gateway-status";

const GATEWAY_URL = process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8787";

export default function Home() {
  return (
    <main className="mx-auto flex max-w-xl flex-col gap-8 px-4 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-4xl font-semibold tracking-tight">Parley</h1>
        <p className="text-zinc-600 dark:text-zinc-400">
          AI voice receptionist for small service businesses. Milestone M0: foundation.
        </p>
      </header>
      <GatewayStatus gatewayUrl={GATEWAY_URL} />
    </main>
  );
}
