import type { CliIo } from "../context.ts";

export type DeploySnapshotFields = {
  status?: string;
  preview_url?: string | null;
  mailbox_url?: string | null;
  mail_from?: string | null;
  last_error?: string | null;
  last_error_detail?: string | null;
  expires_at?: string | null;
  superseded?: boolean;
};

/** Settled deploy presentation shared by core, poll, and forge-note. */
export type DeploySettled = {
  previewUrl: string;
  mailboxUrl?: string;
  mailFrom?: string;
  expiresAt?: string;
};

export type DeployOutcome =
  | { kind: "ready"; settled: DeploySettled }
  | { kind: "failed"; message: string }
  | { kind: "superseded"; message: string }
  | { kind: "pending" };

export const DEPLOY_QUEUED_MESSAGE = "queued behind the running deploy";

export function deployOutcome(data: DeploySnapshotFields): DeployOutcome {
  if (data.superseded === true) {
    return { kind: "superseded", message: DEPLOY_QUEUED_MESSAGE };
  }
  if (data.last_error) {
    if (typeof data.last_error_detail === "string" && data.last_error_detail.trim() !== "") {
      return {
        kind: "failed",
        message: `${data.last_error}: ${data.last_error_detail.trim()}`,
      };
    }
    return { kind: "failed", message: data.last_error };
  }
  if (data.status === "failed") {
    return { kind: "failed", message: "preview_failed" };
  }
  if (
    data.status === "running" &&
    typeof data.preview_url === "string" &&
    data.preview_url.length > 0
  ) {
    const mailboxRaw = typeof data.mailbox_url === "string" ? data.mailbox_url.trim() : "";
    const fromRaw = typeof data.mail_from === "string" ? data.mail_from.trim() : "";
    const expiresRaw = typeof data.expires_at === "string" ? data.expires_at.trim() : "";
    return {
      kind: "ready",
      settled: {
        previewUrl: data.preview_url,
        ...(mailboxRaw !== "" ? { mailboxUrl: mailboxRaw } : {}),
        ...(fromRaw !== "" ? { mailFrom: fromRaw } : {}),
        ...(expiresRaw !== "" ? { expiresAt: expiresRaw } : {}),
      },
    };
  }
  return { kind: "pending" };
}

export function printSettled(io: CliIo, settled: DeploySettled): void {
  io.stdout(`preview_url=${settled.previewUrl}`);
  if (settled.mailboxUrl) {
    io.stdout(`mailbox_url=${settled.mailboxUrl}`);
  }
  if (settled.mailFrom) {
    io.stdout(`mail_from=${settled.mailFrom}`);
  }
  if (settled.expiresAt) {
    io.stdout(`expires_at=${settled.expiresAt}`);
  }
}
