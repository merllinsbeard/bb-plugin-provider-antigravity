import { readDirectQuota } from "../usage/direct-api.ts";
import { createPrintRunner, probeQuota } from "../usage/probe.ts";
import type { ProbeOutcome } from "../usage/types.ts";
import { accountCommand, disableForVerification, isAuthenticated, isUsable, type Account, type PoolPaths } from "./account.ts";
import { NATIVE_READING_TTL_MS, readQuotaCache, writeQuotaCache } from "./quota-cache.ts";

/**
 * Live quota of one account. A disabled account is not asked: it waits for its owner. A probe from the last
 * seconds is served from the account's cache unless `refresh` asks for a new one. An account Google wants
 * verified is disabled here, so no later caller probes it again.
 */
export async function probeAccount(
  paths: PoolPaths,
  account: Account,
  locateBinary: () => string | null,
  { refresh = false }: { readonly refresh?: boolean } = {},
): Promise<ProbeOutcome> {
  if (account.disabled) return { ok: false, failure: { status: "disabled" } };
  if (!isUsable(account)) return { ok: false, failure: { status: "error", message: `agy-pool: ${account.egress.problem}` } };
  const readingTtlMs = account.probeMode === "native" ? NATIVE_READING_TTL_MS : undefined;
  const cached = refresh ? null : readQuotaCache(account.dir, Date.now(), readingTtlMs);
  if (cached !== null) return cached;
  const outcome = await probeQuota({
    locateBinary,
    hasAuthToken: () => isAuthenticated(account),
    readDirect:
      account.probeMode === "native"
        ? async () => ({ kind: "fallback" })
        : () => readDirectQuota({ accountDir: account.dir, route: account.egress }),
    runPrint: createPrintRunner({ command: (binary, args) => accountCommand(paths, account, binary, args) }),
  });
  if (!outcome.ok && outcome.failure.status === "verification_required") disableForVerification(account);
  // Stamped when the probe ended, so a slow one (agy's 20 s fallback) still gets its whole cache window.
  else writeQuotaCache(account.dir, outcome, Date.now());
  return outcome;
}
