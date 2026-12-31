import { Elysia } from "elysia";

export const healthRoutes = new Elysia()
  .get("/healthz", () => ({ ok: true }))
  .head("/healthz", () => ({ ok: true }));
