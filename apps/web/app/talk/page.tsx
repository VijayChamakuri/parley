import Link from "next/link";
import { requirePageSession } from "../../lib/session";
import { TalkClient } from "./talk-client";

const GATEWAY_URL = process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8788";

export const dynamic = "force-dynamic";
export const metadata = { title: "Talk to Parley" };

export default async function TalkPage() {
  await requirePageSession();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-10">
      <header className="flex flex-col gap-1">
        <Link href="/" className="text-sm text-zinc-500 hover:underline">
          Parley
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">Talk to the receptionist</h1>
        <p className="text-zinc-600 dark:text-zinc-400">
          Press start, allow the microphone, and speak. Talk over the agent to interrupt it.
          Headphones help: they keep the agent&apos;s voice out of your mic.
        </p>
      </header>
      <TalkClient gatewayUrl={GATEWAY_URL} />
    </main>
  );
}
