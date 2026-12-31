import { SERVICE_NAME_RE } from "@sprout/preview-env";
import { t } from "elysia";

export const repoIdSchema = t.String({ minLength: 1 });
export const positiveIntSchema = t.Integer({ minimum: 1 });
export const slugSchema = t.String({ pattern: SERVICE_NAME_RE.source });
