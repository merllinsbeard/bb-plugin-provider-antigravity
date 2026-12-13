// The last quota probe of one account, kept in that account's own folder so
// the short-lived `cli.ts resolve` runs a burst of thread starts spawns, the
// usage panel and `agy-pool list` share one answer from Google instead of each
// asking again. One file per account: concurrent writers never share a file,
// and the newest complete write wins through rename.
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProbeOutcome } from "../usage/types.ts";

export const QUOTA_CACHE_FILE = "agy-pool-quota-cache.json";

/** A reading stays good this long; quota moves slowly next to a thread start. */
const READING_TTL_MS = 45_000;
/** Native-probe accounts skip direct HTTPS polling and cache `agy -p /usage` readings for 3 minutes. */
export const NATIVE_READING_TTL_MS = 180_000;
/** A probe that failed on the network is not repeated for this long. */
const FAILURE_TTL_MS = 30_000;

const bucketSchema = z.object({
  bucketId: z.string(),
  name: z.string(),
  window: z.enum(["weekly", "5h", "daily", "other"]),
  remainingFraction: z.number(),
  resetsAtIso: z.string().nullable(),
});

const windowSchema = z.object({
  id: z.string(),
  kind: z.literal("custom"),
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});

const outcomeSchema = z.union([
  z.object({
    ok: z.literal(true),
    quota: z.object({ groups: z.array(z.object({ name: z.string(), buckets: z.array(bucketSchema) })) }),
    reading: z.object({
      accountEmail: z.string().nullable(),
      planLabel: z.string().nullable(),
      tier: z.enum(["ULTRA", "ENTERPRISE", "PRO", "FREE"]).nullable().optional(),
      windows: z.array(windowSchema),
    }),
  }),
  z.object({ ok: z.literal(false), failure: z.object({ status: z.literal("expired") }) }),
  z.object({ ok: z.literal(false), failure: z.object({ status: z.enum(["error", "proxy_down"]), message: z.string() }) }),
]);

const entrySchema = z.object({ version: z.literal(1), checkedAt: z.number(), outcome: outcomeSchema });

/** How long an outcome may be served again, or null when the probe learned it without the network and repeats it for free. */
function ttl(outcome: ProbeOutcome, readingTtlMs = READING_TTL_MS): number | null {
  if (outcome.ok) return readingTtlMs;
  const { status } = outcome.failure;
  return status === "error" || status === "proxy_down" || status === "expired" ? FAILURE_TTL_MS : null;
}

/** The account's last probe while it is still fresh at `nowMs`, else null; a missing or unreadable file is a miss. */
export function readQuotaCache(accountDir: string, nowMs: number, readingTtlMs = READING_TTL_MS): ProbeOutcome | null {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path.join(accountDir, QUOTA_CACHE_FILE), "utf8"));
  } catch {
    return null;
  }
  const entry = entrySchema.safeParse(json);
  if (!entry.success) return null;
  const outcome: ProbeOutcome = entry.data.outcome;
  const age = nowMs - entry.data.checkedAt;
  const fresh = ttl(outcome, readingTtlMs);
  return fresh !== null && age >= 0 && age < fresh ? outcome : null;
}

/** Keeps a probe taken at `nowMs`, readable only by the owner, through a temp file so a reader never sees half of it. */
export function writeQuotaCache(accountDir: string, outcome: ProbeOutcome, nowMs: number): void {
  if (ttl(outcome) === null) return;
  const temp = path.join(accountDir, `.${QUOTA_CACHE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, checkedAt: nowMs, outcome })}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path.join(accountDir, QUOTA_CACHE_FILE));
  } catch {
    // An unwritable cache only costs the next caller one more probe.
    rmSync(temp, { force: true });
  }
}

/** Forgets the account's last probe, so the next caller asks Google. */
export function clearQuotaCache(accountDir: string): void {
  rmSync(path.join(accountDir, QUOTA_CACHE_FILE), { force: true });
}
