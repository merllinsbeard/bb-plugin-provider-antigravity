import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isAntigravity } from "./identity.ts";
import { DEFAULT_ACCOUNT } from "./pool/account.ts";
import { poolWeeklyTotal } from "./usage/pool-total.ts";
import { listAccountsMethod, poolHostContract, readAccountUsageMethod } from "./pool-host-contract.ts";
import {
  usageFetchMethod,
  usageListMethod,
  usageMeasurementSchema,
  usageSourceRpcContract,
  type UsageMeasurement,
} from "./usage-contract.ts";

const CACHE_TTL_MS = 60_000;
const UNKNOWN_ACCOUNT = { accountEmail: null, planLabel: null };
const HOST_CALL_TIMEOUT_MS = 40_000;
/** [host, provider, account] names one account; [host, provider] names the pool's weekly total. */
const locatorSchema = z.union([
  z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
  z.tuple([z.string().min(1), z.string().min(1)]),
]);

export function registerUsageSource(bb: BbPluginApi) {
  const poolHost = bb.hosts.experimental_client({ contract: poolHostContract });
  const knownAccounts = new Map<string, readonly string[]>();
  /** Each account's last answer from its host, ok or not, with when it was asked; `observedAt` stays the last success. */
  const cache = new Map<string, { readonly measurement: UsageMeasurement; readonly checkedAt: number }>();
  const pending = new Map<string, { refresh: boolean; promise: Promise<UsageMeasurement> }>();

  const loadTotal = async (hostId: string, providerId: string, refresh: boolean): Promise<UsageMeasurement> => {
    const machine = (await bb.sdk.hosts.list()).find((candidate) => candidate.id === hostId);
    if (!machine) throw new Error("Usage resource no longer exists.");
    const accounts = await poolAccounts(machine);
    const measurements = await Promise.all(
      accounts.map((account) => collect(JSON.stringify([hostId, providerId, account]), refresh)),
    );
    const observed = measurements.flatMap((m) => (m.usage.status === "ok" && m.observedAt !== null ? [m.observedAt] : []));
    return usageMeasurementSchema.parse({
      accountKey: null,
      observedAt: observed.length > 0 ? Math.min(...observed) : null,
      usage: poolWeeklyTotal(measurements.map((m) => m.usage)),
    });
  };

  const load = async (resourceId: string, refresh: boolean): Promise<UsageMeasurement> => {
    const locator = locatorSchema.parse(JSON.parse(resourceId));
    if (locator.length === 2) return loadTotal(locator[0], locator[1], refresh);
    const [hostId, providerId, account] = locator;
    const machine = (await bb.sdk.hosts.list()).find((candidate) => candidate.id === hostId);
    if (!machine) throw new Error("Usage resource no longer exists.");
    const cached = cache.get(resourceId);
    const previous = cached?.measurement;
    const unavailable = (message: string) =>
      usageMeasurementSchema.parse({
        accountKey: null,
        observedAt: previous?.observedAt ?? null,
        usage: { ...UNKNOWN_ACCOUNT, status: "error", message },
      });
    if (machine.status === "disconnected") return unavailable("Machine is disconnected.");
    const providers = await bb.sdk.providers.list({ hostId, capability: "usage" });
    if (!providers.some((provider) => provider.id === providerId && isAntigravity(provider)))
      throw new Error("Usage resource no longer exists.");
    // A failing account is served from the cache too, so every view of the panel does not ask Google again.
    if (!refresh && cached !== undefined && Date.now() - cached.checkedAt < CACHE_TTL_MS) return cached.measurement;
    let read;
    try {
      read = await poolHost.call(readAccountUsageMethod, { account, refresh }, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
    } catch {
      return unavailable("Usage could not be collected from this machine.");
    }
    if (!read.found) throw new Error("Usage resource no longer exists.");
    const value = usageMeasurementSchema.parse({
      accountKey: null,
      observedAt: read.usage.status === "ok" ? Date.now() : (previous?.observedAt ?? null),
      usage: read.usage,
    });
    cache.set(resourceId, { measurement: value, checkedAt: Date.now() });
    return value;
  };

  const poolAccounts = async (machine: { id: string; status: string }): Promise<readonly string[]> => {
    if (machine.status !== "disconnected") {
      try {
        const { accounts } = await poolHost.call(listAccountsMethod, {}, { hostId: machine.id, timeoutMs: HOST_CALL_TIMEOUT_MS });
        knownAccounts.set(machine.id, accounts);
        return accounts;
      } catch {}
    }
    return knownAccounts.get(machine.id) ?? [DEFAULT_ACCOUNT];
  };

  const collect = async (resourceId: string, refresh: boolean): Promise<UsageMeasurement> => {
    const running = pending.get(resourceId);
    if (running) {
      if (!refresh || running.refresh) return running.promise;
      await running.promise.catch(() => undefined);
      return collect(resourceId, refresh);
    }
    const promise = load(resourceId, refresh).finally(() => pending.delete(resourceId));
    pending.set(resourceId, { refresh, promise });
    return promise;
  };

  bb.rpc.register(
    usageSourceRpcContract,
    {
      async [usageListMethod]() {
        const hosts = await bb.sdk.hosts.list();
        const resources = (
          await Promise.all(
            hosts.map(async (machine) => {
              const providers = (await bb.sdk.providers.list({ hostId: machine.id, capability: "usage" })).filter(
                isAntigravity,
              );
              if (providers.length === 0) return [];
              const accounts = await poolAccounts(machine);
              const scope = { kind: "host" as const, hostId: machine.id, hostName: machine.name };
              return providers.flatMap((provider) => [
                ...(accounts.length > 1
                  ? [
                      {
                        id: JSON.stringify([machine.id, provider.id]),
                        accountKey: null,
                        providerId: provider.id,
                        label: `${provider.displayName} · all accounts`,
                        scope,
                      },
                    ]
                  : []),
                ...accounts.map((account) => ({
                  id: JSON.stringify([machine.id, provider.id, account]),
                  accountKey: null,
                  providerId: provider.id,
                  label: `${provider.displayName} · ${account}`,
                  scope,
                })),
              ]);
            }),
          )
        ).flat();
        const ids = new Set(resources.map((resource) => resource.id));
        for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
        return { resources };
      },
      [usageFetchMethod]: ({ resourceId, refresh }) => collect(resourceId, refresh),
    },
    {
      experimental_discoverable: true,
      experimental_description: "Host-local Google Antigravity quota for each pool account, read via the documented agy CLI.",
    },
  );
}
