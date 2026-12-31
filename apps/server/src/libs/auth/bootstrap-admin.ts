import type { StateDb } from "../db/client.ts";
import { persistAdminTokenFile } from "./admin-token-file.ts";
import { ensureAdminToken, findActive } from "./store.ts";

export async function bootstrapAdminToken(
  db: StateDb,
  configured: string | undefined,
  adminTokenPath: string,
): Promise<void> {
  const result = await ensureAdminToken(db, configured);

  if (result.status === "pinned" || result.status === "generated") {
    await persistAdminTokenFile(result.raw, adminTokenPath);
    if (result.status === "generated") {
      console.warn(
        "SPROUT_ADMIN_TOKEN not set; generated bootstrap admin token (store securely):",
        result.raw,
      );
    }
    return;
  }

  const path = adminTokenPath;
  try {
    const text = (await Bun.file(path).text()).trim();
    if (!text) throw new Error("empty");
    const auth = await findActive(db, text);
    if (auth?.scope !== "admin") throw new Error("not-admin");
  } catch {
    throw new Error(
      `Admin token exists in the control-plane DB but ${path} is missing, empty, or does not match an active admin token. Set SPROUT_ADMIN_TOKEN or restore the file.`,
    );
  }
}
