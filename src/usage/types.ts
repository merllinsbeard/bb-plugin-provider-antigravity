export type QuotaWindowSpan = "weekly" | "5h" | "daily" | "other";

export type ProviderQuotaBucket = {
  readonly bucketId: string;
  readonly name: string;
  readonly window: QuotaWindowSpan;
  readonly remainingFraction: number;
  readonly resetsAtIso: string | null;
};

export type ProviderQuotaGroup = {
  readonly name: string;
  readonly buckets: readonly ProviderQuotaBucket[];
};

export type ProviderQuota = { readonly groups: readonly ProviderQuotaGroup[] };

export type QuotaWindow = {
  readonly id: string;
  readonly kind: "custom";
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt: string | null;
};

/** Subscription tier from loadCodeAssist; only the direct quota API reports it. */
export type Tier = "ULTRA" | "ENTERPRISE" | "PRO" | "FREE";

export type QuotaReading = {
  readonly accountEmail: string | null;
  readonly planLabel: string | null;
  readonly tier?: Tier | null;
  readonly windows: readonly QuotaWindow[];
};

export type ProbeFailure =
  /**
   * `verification_required`: Google answers 403 VALIDATION_REQUIRED until the owner verifies the account in a browser.
   * `disabled`: the account is out of the pool (`agy-pool disable`), so nobody asked Google.
   */
  | { readonly status: "not_installed" | "unauthenticated" | "expired" | "verification_required" | "disabled" }
  /** The account's proxy failed: agy would fail closed on it too. */
  | { readonly status: "proxy_down"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

export type ProbeOutcome =
  | { readonly ok: true; readonly quota: ProviderQuota; readonly reading: QuotaReading }
  | { readonly ok: false; readonly failure: ProbeFailure };
