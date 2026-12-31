const PREVIEW_DB_NAME_RE = /^sprout_([a-z][a-z0-9]*)_pr([1-9][0-9]*)$/;

const RESERVED_PREVIEW_SLUGS: ReadonlySet<string> = new Set(["tmp", "wt"]);

export function previewDbName(slug: string, prId: number): string {
  return `sprout_${slug}_pr${prId}`;
}

export function isReservedPreviewSlug(slug: string): boolean {
  return RESERVED_PREVIEW_SLUGS.has(slug);
}

export function parsePreviewDbName(datname: string): { slug: string; prId: number } | null {
  const match = PREVIEW_DB_NAME_RE.exec(datname);
  if (!match) return null;
  const slug = match[1]!;
  if (isReservedPreviewSlug(slug)) return null;
  const prId = Number(match[2]);
  if (!Number.isSafeInteger(prId) || prId <= 0) return null;
  return { slug, prId };
}

export function isPreviewDbName(name: string): boolean {
  return parsePreviewDbName(name) !== null;
}
