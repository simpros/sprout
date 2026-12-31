import { defineConfig } from "drizzle-kit";

const stateDbPath = process.env.SPROUT_STATE_DB_PATH?.trim() || "sprout.db";

export default defineConfig({
  schema: "./src/libs/db/schema.ts",
  out: "./drizzle",
  dialect: "sqlite",
  dbCredentials: {
    url: stateDbPath,
  },
});
