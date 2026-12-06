import { parseArgs } from "node:util";
import { createUser, type UserRole } from "../auth";
import { createSql } from "../client";
import { loadRootEnv, requireDatabaseUrl } from "../env";
import { isUuid } from "../tenant";

// pnpm user:create --tenant TENANT_ID --email EMAIL --role owner|staff
// The password comes from stdin, never argv (argv shows up in ps and shell
// history): typed at a hidden prompt, or piped in.

/** Read a line from a terminal without echoing it. */
function promptHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const done = (result: string | Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(value);
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function readPiped(): Promise<string> {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.replace(/\r?\n$/, "");
}

async function main(): Promise<number> {
  loadRootEnv();
  const { values } = parseArgs({
    options: {
      tenant: { type: "string" },
      email: { type: "string" },
      role: { type: "string", default: "owner" },
    },
  });
  const tenantId = values.tenant ?? "";
  const role = values.role as UserRole;
  if (!isUuid(tenantId) || !values.email || !["owner", "staff"].includes(role)) {
    console.error(
      "Usage: pnpm user:create --tenant TENANT_ID --email EMAIL --role owner|staff (password on stdin)",
    );
    return 2;
  }
  const password = process.stdin.isTTY ? await promptHidden("Password: ") : await readPiped();

  const sql = createSql(requireDatabaseUrl(), { max: 1 });
  try {
    const id = await createUser(sql, { tenantId, email: values.email, password, role });
    console.log(`Created ${role} user ${id} for tenant ${tenantId}.`);
    return 0;
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.error(
      code === "23505"
        ? "A user with that email already exists."
        : `Could not create the user: ${(error as Error).message}`,
    );
    return 1;
  } finally {
    await sql.end();
  }
}

process.exitCode = await main();
