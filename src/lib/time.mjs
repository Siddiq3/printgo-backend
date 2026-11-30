// India-time helpers: daily page limits reset at midnight IST.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export const nowIso = () => new Date().toISOString();

/** YYYY-MM-DD in IST for a timestamp (ms). */
export function istDate(ms = Date.now()) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC ISO string for 00:00 IST, `daysAgo` days before today. */
export function istDayStartIso(daysAgo = 0, ms = Date.now()) {
  const day = istDate(ms - daysAgo * 24 * 60 * 60 * 1000);
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - IST_OFFSET_MS).toISOString();
}

/** Unix seconds `days` from now, for DynamoDB TTL. */
export const ttlInDays = (days) => Math.floor(Date.now() / 1000) + days * 24 * 60 * 60;
