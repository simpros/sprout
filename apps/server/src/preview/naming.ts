// Container names only; volume names live in @sprout/preview-env.
import { parsePrefixedName, previewContainerName } from "@sprout/preview-env";
import type { CatalogContainer } from "../docker/port.ts";

export { previewContainerName };

const PREVIEW_APP_CONTAINER_RE = /^sprout-([a-zA-Z0-9]+)-pr-(\d+)$/;
const PREVIEW_SERVICE_CONTAINER_RE = /^sprout-([a-zA-Z0-9]+)-pr-(\d+)-svc-([a-zA-Z0-9]+)$/;

export function previewServiceContainerName(
  slug: string,
  prId: number,
  serviceName: string,
): string {
  return `sprout-${slug}-pr-${prId}-svc-${serviceName}`;
}

/** One-shot seed run name; the suffix stays outside the catalog regex. */
export function seedImageRunName(slug: string, prId: number): string {
  return `sprout-${slug}-pr-${prId}-seed`;
}

export function parsePreviewContainerName(
  name: string,
):
  | { slug: string; prId: number; kind: "app" }
  | { slug: string; prId: number; kind: "service"; serviceName: string }
  | null {
  const service = parsePrefixedName(name, PREVIEW_SERVICE_CONTAINER_RE);
  if (service) {
    return {
      slug: service.slug,
      prId: service.prId,
      kind: "service",
      serviceName: service.tail[0]!,
    };
  }
  const app = parsePrefixedName(name, PREVIEW_APP_CONTAINER_RE);
  if (!app) return null;
  return { slug: app.slug, prId: app.prId, kind: "app" };
}

export function toCatalogContainer(
  containerId: string,
  containerName: string,
  parsed: NonNullable<ReturnType<typeof parsePreviewContainerName>>,
): CatalogContainer {
  return { ...parsed, containerId, containerName };
}
