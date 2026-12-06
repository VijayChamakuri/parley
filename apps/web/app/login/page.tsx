import { loginAction } from "../actions";
import { PageTitle } from "../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Log in · Parley" };

const ERRORS: Record<string, string> = {
  invalid: "That email and password do not match.",
  rate_limited: "Too many failed attempts for this email. Try again in 15 minutes.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; next?: string }>;
}) {
  const { error, next } = await searchParams;
  const message = error ? ERRORS[error] : undefined;
  return (
    <main className="mx-auto flex max-w-sm flex-col gap-6 px-4 py-16">
      <PageTitle title="Log in" subtitle="Parley dashboard" />
      {message && (
        <p
          role="alert"
          className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200"
        >
          {message}
        </p>
      )}
      <form action={loginAction} className="flex flex-col gap-4">
        <input type="hidden" name="next" value={next ?? ""} />
        <label className="flex flex-col gap-1 text-sm">
          Email
          <input
            name="email"
            type="email"
            autoComplete="username"
            required
            className="rounded-lg border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Password
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            className="rounded-lg border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900"
          />
        </label>
        <button
          type="submit"
          className="rounded-full bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          Log in
        </button>
      </form>
      <p className="text-xs text-zinc-500">
        Accounts are created with <code>pnpm user:create</code>.
      </p>
    </main>
  );
}
