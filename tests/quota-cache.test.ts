import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NATIVE_READING_TTL_MS, QUOTA_CACHE_FILE, clearQuotaCache, readQuotaCache, writeQuotaCache } from "../src/pool/quota-cache.ts";
import type { ProbeOutcome } from "../src/usage/types.ts";

const T0 = 1_796_000_000_000;

const ok: ProbeOutcome = {
  ok: true,
  quota: {
    groups: [
      {
        name: "Gemini Models",
        buckets: [{ bucketId: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.4, resetsAtIso: "2026-12-02T23:00:00.000Z" }],
      },
    ],
  },
  reading: {
    accountEmail: null,
    planLabel: null,
    tier: "PRO",
    windows: [{ id: "gemini-5h", kind: "custom", label: "5h · Gemini", usedPercent: 60, resetsAt: "2026-12-02T23:00:00.000Z" }],
  },
};
const failed: ProbeOutcome = { ok: false, failure: { status: "error", message: "proxy 127.0.0.1:9 failed; quota was not read." } };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-quota-cache-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("per-account quota cache", () => {
  it("serves a reading for 45 s and a failed probe for 30 s", () => {
    writeQuotaCache(dir, ok, T0);
    expect(readQuotaCache(dir, T0 + 44_999)).toEqual(ok);
    expect(readQuotaCache(dir, T0 + 45_000)).toBeNull();
    writeQuotaCache(dir, failed, T0);
    expect(readQuotaCache(dir, T0 + 29_999)).toEqual(failed);
    expect(readQuotaCache(dir, T0 + 30_000)).toBeNull();
  });

  it("keeps a native-probe reading fresh for 180 s while failed probes stay at 30 s", () => {
    writeQuotaCache(dir, ok, T0);
    expect(readQuotaCache(dir, T0 + 45_000, NATIVE_READING_TTL_MS)).toEqual(ok);
    expect(readQuotaCache(dir, T0 + 179_999, NATIVE_READING_TTL_MS)).toEqual(ok);
    expect(readQuotaCache(dir, T0 + 180_000, NATIVE_READING_TTL_MS)).toBeNull();
    writeQuotaCache(dir, failed, T0);
    expect(readQuotaCache(dir, T0 + 29_999, NATIVE_READING_TTL_MS)).toEqual(failed);
    expect(readQuotaCache(dir, T0 + 30_000, NATIVE_READING_TTL_MS)).toBeNull();
  });

  it("keeps nothing a probe learns without the network", () => {
    writeQuotaCache(dir, { ok: false, failure: { status: "unauthenticated" } }, T0);
    writeQuotaCache(dir, { ok: false, failure: { status: "not_installed" } }, T0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("is readable only by the owner and leaves no temp file behind", () => {
    writeQuotaCache(dir, ok, T0);
    expect(readdirSync(dir)).toEqual([QUOTA_CACHE_FILE]);
    expect(statSync(path.join(dir, QUOTA_CACHE_FILE)).mode & 0o777).toBe(0o600);
  });

  it("treats a corrupt, foreign or future-dated file as a miss", () => {
    for (const text of ["{not json", JSON.stringify({ version: 9 }), JSON.stringify({ version: 1, checkedAt: T0, outcome: { ok: true } })]) {
      writeFileSync(path.join(dir, QUOTA_CACHE_FILE), text);
      expect(readQuotaCache(dir, T0)).toBeNull();
    }
    writeQuotaCache(dir, ok, T0 + 60_000);
    expect(readQuotaCache(dir, T0)).toBeNull();
  });

  it("drops the reading when cleared, and clearing an empty folder is harmless", () => {
    writeQuotaCache(dir, ok, T0);
    clearQuotaCache(dir);
    clearQuotaCache(dir);
    expect(readQuotaCache(dir, T0)).toBeNull();
  });
});
