import { t, type UnwrapModels } from "elysia";

const EXPIRES_PATTERN =
  "^\\s*(?:-?\\d{1,8}[smhd]|\\d{4}-\\d{2}-\\d{2}(?:[Tt]\\d{2}:\\d{2}:[0-5]\\d(?:\\.\\d+)?(?:[Zz]|[+-]\\d{2}:\\d{2}))?)\\s*$";

const DURATION_RE = /^(-?\d+)([smhd])$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const MAX_DATE_MS = 8_640_000_000_000_000;
const UNIT_MS = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (daysInMonth[month - 1] ?? 0);
}

function representable(ms: number): boolean {
  return (
    Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS && !Number.isNaN(new Date(ms).getTime())
  );
}

function validExpires(value: string): boolean {
  const trimmed = value.trim();
  const duration = DURATION_RE.exec(trimmed);
  if (duration) {
    const amount = Number(duration[1]);
    const unit = duration[2] as keyof typeof UNIT_MS;
    if (!Number.isSafeInteger(amount)) return false;
    return representable(Date.now() + amount * UNIT_MS[unit]);
  }
  const dateTime = DATE_TIME_RE.exec(trimmed);
  if (dateTime) {
    const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = dateTime;
    if (!validCalendarDate(Number(year), Number(month), Number(day))) return false;
    if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
    if (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59)) {
      return false;
    }
    return representable(Date.parse(trimmed));
  }
  const date = DATE_RE.exec(trimmed);
  if (date) {
    const [, year, month, day] = date;
    if (!validCalendarDate(Number(year), Number(month), Number(day))) return false;
    return representable(Date.parse(trimmed));
  }
  return false;
}

export const PreviewsAccessGet = {
  Query: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
    expires: t.Optional(
      t.Refine(
        t.String({ pattern: EXPIRES_PATTERN }),
        validExpires,
        () => "--expires must be like 30m, 12h, 7d, or an ISO date",
      ),
    ),
  }),
} as const;

export type PreviewsAccessGet = UnwrapModels<typeof PreviewsAccessGet>;

export const PreviewsAccessRevokePost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
  }),
} as const;

export type PreviewsAccessRevokePost = UnwrapModels<typeof PreviewsAccessRevokePost>;

export const InternalPreviewAuthGet = {
  Headers: t.Object({
    "x-forwarded-host": t.Optional(t.String()),
    host: t.Optional(t.String()),
    "x-forwarded-uri": t.Optional(t.String()),
    "x-forwarded-proto": t.Optional(t.String()),
    cookie: t.Optional(t.String()),
    authorization: t.Optional(t.String()),
  }),
} as const;

export type InternalPreviewAuthGet = UnwrapModels<typeof InternalPreviewAuthGet>;
