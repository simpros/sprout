import { previewAuthMode } from "@sprout/preview-env";
import type { ProvisionInput } from "./types.ts";

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry !== undefined) sorted[key] = stableValue(entry);
    }
    return sorted;
  }
  return value;
}

export function deployIntentFingerprint(input: ProvisionInput): string {
  const seed =
    input.seed === undefined
      ? null
      : {
          image: input.seed.image,
          env: [...input.seed.env].sort(),
          args: [...input.seed.args],
        };
  return JSON.stringify(
    stableValue({
      slug: input.slug,
      hostname: input.hostname,
      appImage: input.appImage,
      seed,
      appEnv: [...input.appEnv].sort(),
      services: input.services ?? [],
      labels: input.labels ?? {},
      reseed: input.reseed === true,
      auth: previewAuthMode(input.auth),
      previewAuth: input.previewAuth === undefined ? null : { address: input.previewAuth.address },
      traefikTls: input.traefikTls ?? null,
      traefikForwardAuth: input.traefikForwardAuth ?? null,
      plan: input.plan,
    }),
  );
}
