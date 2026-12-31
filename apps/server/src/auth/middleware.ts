import { Elysia, HTTPError } from "elysia";
import type { StateDb } from "../infrastructure/db/client.ts";
import { type AuthContext, findActive } from "./store.ts";
import { parseBearer } from "./tokens.ts";

export type { AuthContext };

export class UnauthorizedError extends HTTPError.id("unauthorized", 401) {}
export class ForbiddenError extends HTTPError.id("forbidden", 403) {}

type AuthGuardContext = {
  auth: AuthContext | null;
};

export function requireAuth({ auth }: AuthGuardContext) {
  if (!auth) return new UnauthorizedError();
}

export function requireAdmin({ auth }: AuthGuardContext) {
  if (!auth) return new UnauthorizedError();
  if (auth.scope !== "admin") return new ForbiddenError();
}

export function authPlugin(db: StateDb) {
  return new Elysia({ name: "auth" }).derive(
    "plugin",
    async ({ request }): Promise<{ auth: AuthContext | null }> => {
      const raw = parseBearer(request.headers.get("authorization"));
      if (!raw) return { auth: null };
      return { auth: await findActive(db, raw) };
    },
  );
}
