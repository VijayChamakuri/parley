import { defineConfig } from "drizzle-kit";

// Generating migrations does not need a database connection.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
});
