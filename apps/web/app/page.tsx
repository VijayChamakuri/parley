import Link from "next/link";
import { GatewayStatus } from "./gateway-status";

const GATEWAY_URL = process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8788";

export default function Home() {
  return (
    <main className="mx-auto flex max-w-xl flex-col gap-8 px-4 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-4xl font-semibold tracking-tight">Parley</h1>
        <p className="text-zinc-600 dark:text-zinc-400">
          AI voice receptionist for small service businesses. Milestone M2: tools and dashboard.
        </p>
      </header>
      <GatewayStatus gatewayUrl={GATEWAY_URL} />
      <Link
        href="/talk"
        className="self-start rounded-full bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        Talk to the receptionist
      </Link>
    </main>
  );
}
