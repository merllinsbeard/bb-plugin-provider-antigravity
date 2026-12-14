// When the whole Antigravity pool is out of quota for longer than a short pause,
// a thread the owner works in directly continues on another provider the way
// bb's own "Hand off to new thread" does: a new thread in the same environment
// whose prompt starts with `Continue from @thread:<id>`. A short pause is left to
// the retry listener (`quota-retry.ts`), which waits for the reset on
// Antigravity and asks for the hand-off only once its retries run out. Child threads stay out: their parent agent gets
// the failure and applies its own fallback, and two actors relaunching the same
// work is what this must not cause. Plugin-spawned threads stay out because the
// plugin that started them owns their retries.
//
// One exhaustion episode gets one successor. Until the source thread completes a
// turn again, each later turn of it that fails on the same exhaustion (bb's
// child notices, the owner's or an agent's message) is forwarded to that
// successor, queued behind its running turn, instead of starting another one;
// on 26.11 three successors took the same work within three minutes. A turn the
// successor itself asked for is dropped. An archived or deleted successor, a
// completed turn since the hand-off, or a failed send starts a new successor. A
// read that fails says nothing about the successor, so it starts none.
import { experimental_BbHttpError as BbHttpError, type BbPluginApi, type PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ANTIGRAVITY } from "./identity.ts";

type ThreadResponse = PluginThreadEventPayloads["thread.failed"]["thread"];
export type ProviderUsageSnapshot = Awaited<ReturnType<BbPluginApi["sdk"]["system"]["usageLimits"]>>;

export type HandoffTarget = {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string;
};

export type HandoffPick =
  | { readonly kind: "target"; readonly target: HandoffTarget }
  | { readonly kind: "all-exhausted"; readonly nearestReset: string | null };

/**
 * Parses a comma- or newline-separated list of `<providerId>/<model> <reasoningLevel>` entries,
 * prepending `primary` when configured and deduplicating identical entries in order.
 */
export function parseHandoffTargets(primary: HandoffTarget, fallbacksRaw: string): HandoffTarget[] {
  const out: HandoffTarget[] = [];
  const seen = new Set<string>();
  const push = (t: HandoffTarget) => {
    const providerId = t.providerId.trim();
    const model = t.model.trim();
    const reasoningLevel = t.reasoningLevel.trim();
    if (!providerId || !model || !reasoningLevel) return;
    const key = `${providerId}/${model} ${reasoningLevel}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ providerId, model, reasoningLevel });
  };
  push(primary);
  for (const raw of fallbacksRaw.split(/[,\n]+/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([^\s/]+)\/(\S+)\s+(\S+)$/.exec(line);
    if (match === null) continue;
    push({ providerId: match[1], model: match[2], reasoningLevel: match[3] });
  }
  return out;
}

function isAntigravity3pModel(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes("claude") || lower.includes("gpt");
}

function isSameExhaustedBucket(
  candidate: HandoffTarget,
  sourceProviderId: string,
  exhaustedFamily: string | null,
): boolean {
  if (candidate.providerId !== sourceProviderId) return false;
  if (sourceProviderId !== ANTIGRAVITY.providerId) return true;
  if (exhaustedFamily === null) return true;
  const exhausted3p = /claude|gpt|3p/i.test(exhaustedFamily);
  return exhausted3p === isAntigravity3pModel(candidate.model);
}

type UsageWindow = {
  readonly id?: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt: string | null;
  readonly model?: string | null;
};

function matchingUsageWindows(providerId: string, model: string, windows: readonly UsageWindow[]): readonly UsageWindow[] {
  if (providerId === ANTIGRAVITY.providerId) {
    const want3p = isAntigravity3pModel(model);
    return windows.filter((w) => {
      const tag = `${w.id ?? ""} ${w.label}`;
      const is3p = /3p|claude|gpt/i.test(tag);
      return want3p ? is3p : !is3p && /gemini/i.test(tag);
    });
  }
  const lowerModel = model.toLowerCase();
  // Unscoped windows gate every model on the account; model-scoped windows gate only their matching model.
  return windows.filter((w) => w.model === undefined || w.model === null || lowerModel.includes(w.model.toLowerCase()));
}

function earliestIso(values: readonly (string | null | undefined)[]): string | null {
  let best: { iso: string; ms: number } | null = null;
  for (const iso of values) {
    if (typeof iso !== "string") continue;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) continue;
    if (best === null || ms < best.ms) best = { iso, ms };
  }
  return best?.iso ?? null;
}

/**
 * Picks the first target in `candidates` that is not the exhausted source bucket and has headroom in `usage`.
 * Fails open to the first non-same-bucket candidate when `usage` is null (usage lookup unavailable).
 * Returns `all-exhausted` only when live usage confirms every eligible candidate is unavailable or at 100%.
 */
export function pickHandoffTarget(
  candidates: readonly HandoffTarget[],
  usage: ProviderUsageSnapshot | null,
  sourceProviderId: string,
  exhaustedFamily: string | null,
): HandoffPick | null {
  const eligible = candidates.filter((c) => !isSameExhaustedBucket(c, sourceProviderId, exhaustedFamily));
  if (eligible.length === 0) return null;
  if (usage === null) return { kind: "target", target: eligible[0] };

  const exhaustedResets: (string | null)[] = [];
  for (const candidate of eligible) {
    const entry = usage[candidate.providerId];
    if (entry === undefined || entry.status === "error") return { kind: "target", target: candidate };
    if (entry.status !== "ok") continue;
    const relevant = matchingUsageWindows(candidate.providerId, candidate.model, entry.windows as readonly UsageWindow[]);
    const blocked = relevant.filter((w) => w.usedPercent >= 100);
    if (blocked.length === 0) return { kind: "target", target: candidate };
    for (const w of blocked) exhaustedResets.push(w.resetsAt);
  }
  return { kind: "all-exhausted", nearestReset: earliestIso(exhaustedResets) };
}

/** The pool's words when no account has room for a family (`src/pool/launcher.ts`), as the relay fails the turn with them. */
const POOL_EXHAUSTED = /agy-pool: every Antigravity account is out of (?:(\S.*?) )?quota\.(?: The nearest reset is (\S+) \(account "[^"]*"\)\.)?/;

export type PoolExhaustion = {
  /** The model family label ("Claude/GPT", "Gemini"), or null when the pool did not know the session's model. */
  readonly family: string | null;
  /** ISO time of the nearest reset, when the pool knew one. */
  readonly resetsAt: string | null;
};

export function parsePoolExhaustion(text: string): PoolExhaustion | null {
  const match = POOL_EXHAUSTED.exec(text);
  return match === null ? null : { family: match[1] ?? null, resetsAt: match[2] ?? null };
}

/**
 * Whether a thread the owner works in waits for its pool on Antigravity instead of handing off: the pool named a reset
 * at most `handoffAfterMinutes` after the failure. On 07.12 a thread handed off at 12:16:25 with Gemini back at 12:18,
 * the owner wrote to the original thread again, and two threads worked on one task. Both quota listeners measure from
 * the failure's own time, so they cannot disagree on a reset near the limit.
 */
export function waitsForReset(exhaustion: PoolExhaustion, failedAtMs: number, handoffAfterMinutes: number): boolean {
  if (exhaustion.resetsAt === null || handoffAfterMinutes <= 0) return false;
  const resetsAtMs = Date.parse(exhaustion.resetsAt);
  return !Number.isNaN(resetsAtMs) && resetsAtMs - failedAtMs <= handoffAfterMinutes * 60_000;
}

/** A thread the owner works in directly on Antigravity: visible, top level, not started by a plugin. */
export function isOwnerThread(thread: Pick<ThreadResponse, "providerId" | "parentThreadId" | "visibility" | "originPluginId">): boolean {
  return thread.providerId === ANTIGRAVITY.providerId && isVisibleTopLevelOwnerThread(thread);
}

/** Any visible, top-level thread the owner works in directly (not a child or plugin-spawned thread). */
export function isVisibleTopLevelOwnerThread(
  thread: Pick<ThreadResponse, "parentThreadId" | "visibility" | "originPluginId">,
): boolean {
  return thread.parentThreadId === null && thread.visibility === "visible" && thread.originPluginId === null;
}

/**
 * The plugin-metadata key on the failed thread: the last exhaustion failure handled, and the successor of its episode.
 * That failure is also where "has the thread completed a turn since" is read from.
 */
const RECORD_KEY = "quotaHandoff";

type HandoffRecord = { readonly failureEventId: string; readonly successorThreadId: string | null };

/**
 * The plugin-metadata key a successor is created with, in the same transaction as the thread: the source and the failure
 * it continues. A successor whose id never reached the source's record is found by it instead of being started twice.
 */
const SUCCESSOR_KEY = "quotaHandoffOf";

function readRecord(metadata: Record<string, unknown>): HandoffRecord | null {
  const value = metadata[RECORD_KEY];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { failureEventId, successorThreadId } = value as Record<string, unknown>;
  return typeof failureEventId === "string"
    ? { failureEventId, successorThreadId: typeof successorThreadId === "string" ? successorThreadId : null }
    : null;
}

/** A text input that opens with `lead` followed by a mention of `thread`. */
function mentionText(thread: ThreadResponse, lead: string, rest: string) {
  const mention = `@thread:${thread.id}`;
  const label = thread.title ?? thread.titleFallback ?? thread.id;
  return {
    type: "text" as const,
    text: `${lead}${mention}${rest}`,
    mentions: [
      {
        start: lead.length,
        end: lead.length + mention.length,
        resource: { kind: "thread" as const, projectId: thread.projectId, threadId: thread.id, label },
      },
    ],
  };
}

function continuationInput(thread: ThreadResponse, exhaustion: PoolExhaustion) {
  const provider = thread.providerId === ANTIGRAVITY.providerId ? "every Antigravity account" : thread.providerId;
  const quota = exhaustion.family === null ? "quota" : `${exhaustion.family} quota`;
  const reset = exhaustion.resetsAt === null ? "" : ` until ${exhaustion.resetsAt}`;
  return [
    mentionText(
      thread,
      "Continue from ",
      "\n\n" +
        `That thread stopped because ${provider} is out of ${quota}${reset}; ` +
        "finish its last task here without redoing work it already finished.",
    ),
  ];
}

type SendInput = Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["input"];

/** The successor this plugin created for `failureEventId` of `thread`, found by the metadata it was created with. */
async function findSuccessor(bb: BbPluginApi, thread: ThreadResponse, failureEventId: string): Promise<string | null> {
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await bb.sdk.threads.list({
      projectId: thread.projectId,
      ...(thread.environmentId === null ? {} : { environmentId: thread.environmentId }),
      originPluginId: ANTIGRAVITY.pluginId,
      archived: false,
      limit,
      offset,
    });
    if (page.length > 0) {
      const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map((successor) => successor.id) });
      const match = threads.find(({ metadata }) => {
        const of = metadata[SUCCESSOR_KEY] as { threadId?: unknown; failureEventId?: unknown } | undefined;
        return of?.threadId === thread.id && of.failureEventId === failureEventId;
      });
      if (match !== undefined) return match.threadId;
    }
    if (page.length < limit) return null;
  }
}

/**
 * The successor of the episode `record` names while that episode is live: the source has completed no turn since the
 * recorded failure and the successor is neither archived nor deleted. Null when there is none. A failed read throws,
 * because an unknown successor may be running and a second one would take the same task.
 */
async function liveSuccessor(bb: BbPluginApi, thread: ThreadResponse, record: HandoffRecord | null): Promise<string | null> {
  if (record === null) return null;
  try {
    // Every turn since the recorded failure failed, or a new successor would have been recorded, so the walk back to it
    // is a few rows. A recorded failure past the window counts as an old episode.
    const recent = await bb.sdk.threads.events.list({
      threadId: thread.id,
      order: "desc",
      limit: "100",
      types: ["turn/completed", "provider/error", "system/error"],
    });
    const handled = recent.findIndex((event) => event.id === record.failureEventId);
    const completed = (event: (typeof recent)[number]) =>
      event.type === "turn/completed" && (event.data as { status?: unknown }).status === "completed";
    if (handled === -1 || recent.slice(0, handled).some(completed)) return null;
    // A claim without a successor id is a spawn whose outcome went unrecorded.
    const successorThreadId = record.successorThreadId ?? (await findSuccessor(bb, thread, record.failureEventId));
    if (successorThreadId === null) return null;
    const successor = await bb.sdk.threads.get({ threadId: successorThreadId }).catch((error: unknown) => {
      if (error instanceof BbHttpError && error.status === 404) return null;
      throw error;
    });
    return successor === null || successor.archivedAt !== null ? null : successorThreadId;
  } catch (error) {
    bb.log.warn(`Could not read the hand-off episode of ${thread.id}, so it stays with the next announcement: ${(error as Error).message}`);
    throw error;
  }
}

/**
 * Settles a later exhaustion failure inside a live episode, and answers whether it did: the failed turn's request goes
 * to the successor, or is dropped when the successor sent it. A failed send leaves it to a new successor; a failed read
 * or claim throws, since the live successor may still take it at the next announcement.
 */
async function forwardToSuccessor(
  bb: BbPluginApi,
  thread: ThreadResponse,
  successorThreadId: string,
  failure: { readonly id: string; readonly seq: number },
): Promise<boolean> {
  const [request] = await bb.sdk.threads.events.list({
    threadId: thread.id,
    beforeSeq: String(failure.seq),
    order: "desc",
    limit: "1",
    types: ["client/turn/requested"],
  });
  const { input, senderThreadId } = (request?.data ?? {}) as { input?: SendInput; senderThreadId?: string | null };
  // Claim the failure before sending, as before spawning: a crash in between loses one message rather than doubling it.
  await bb.sdk.threads.updatePluginMetadata({ threadId: thread.id, set: { [RECORD_KEY]: { failureEventId: failure.id, successorThreadId } } });
  if (senderThreadId === successorThreadId) return true;
  if (!Array.isArray(input)) return false;
  const provider = thread.providerId === ANTIGRAVITY.providerId ? "Antigravity" : thread.providerId;
  try {
    await bb.sdk.threads.send({
      threadId: successorThreadId,
      mode: "queue-if-active",
      input: [
        mentionText(thread, "Forwarded from ", ` because that thread is out of ${provider} quota; the message it could not take follows.`),
        ...input,
      ],
    });
  } catch (error) {
    bb.log.warn(`Could not forward the failed turn of ${thread.id} to ${successorThreadId}: ${(error as Error).message}`);
    return false;
  }
  bb.log.info(`Thread ${thread.id} is still out of ${provider} quota; forwarded its failed turn to ${successorThreadId}.`);
  return true;
}

async function movePinAndSettle(bb: BbPluginApi, thread: ThreadResponse, successorId: string): Promise<void> {
  try {
    if (thread.pinnedAt !== null) await bb.sdk.threads.pin({ threadId: successorId });
    await bb.sdk.plugins.callRpc({
      pluginId: "bb-sidebar",
      method: "settle",
      input: { threadId: thread.id },
      outputSchema: z.object({ ok: z.literal(true) }),
    });
  } catch (error) {
    bb.log.warn(`Could not settle ${thread.id} after its hand-off to ${successorId}: ${(error as Error).message}`);
  }
}

/**
 * bb's own error notification opens the failed thread, which shows only the pool's error. On 25.11 the owner read it
 * there and started the same task by hand next to the running successor, so a second notification opens the successor.
 */
async function announce(
  bb: BbPluginApi,
  thread: ThreadResponse,
  exhaustion: PoolExhaustion,
  successorId: string,
  target: HandoffTarget,
): Promise<void> {
  const isAntigravity = thread.providerId === ANTIGRAVITY.providerId;
  const provider = isAntigravity ? "Every Antigravity account" : thread.providerId;
  const quota = exhaustion.family === null ? "quota" : `${exhaustion.family} quota`;
  const reset = exhaustion.resetsAt === null ? "" : ` until ${exhaustion.resetsAt.slice(0, 10)} ${exhaustion.resetsAt.slice(11, 16)} UTC`;
  const body = isAntigravity
    ? `Every Antigravity account is out of ${quota}${reset}. The task goes on in a new thread; open it from here.`
    : `${provider} is out of ${quota}${reset}. Continuing on ${target.providerId}/${target.model} (${target.reasoningLevel}); open it from here.`;
  try {
    const { channels } = await bb.sdk.plugins.callRpc({
      pluginId: "push-notifications",
      method: "notifications.send",
      input: {
        // bb cuts the title at 80 characters, so the prefix stays short.
        title: `Continues: ${thread.title ?? thread.titleFallback ?? thread.id}`,
        body,
        threadId: successorId,
      },
      outputSchema: z.object({ ok: z.literal(true), channels: z.array(z.string()) }),
    });
    if (channels.length === 0) bb.log.warn(`No notification channel took the hand-off notice of ${thread.id} to ${successorId}.`);
  } catch (error) {
    // The successor already runs; a missing notification channel must not undo or repeat the hand-off.
    bb.log.warn(`Could not announce the hand-off of ${thread.id} to ${successorId}: ${(error as Error).message}`);
  }
}

async function announceAllExhausted(bb: BbPluginApi, thread: ThreadResponse, nearestReset: string | null): Promise<void> {
  const reset = nearestReset === null ? "" : ` Nearest reset: ${nearestReset.slice(0, 10)} ${nearestReset.slice(11, 16)} UTC.`;
  try {
    await bb.sdk.plugins.callRpc({
      pluginId: "push-notifications",
      method: "notifications.send",
      input: {
        title: `All quotas exhausted: ${thread.title ?? thread.titleFallback ?? thread.id}`,
        body: `Every configured hand-off provider is currently unavailable or out of quota.${reset}`,
        threadId: thread.id,
      },
      outputSchema: z.object({ ok: z.literal(true), channels: z.array(z.string()) }),
    });
  } catch (error) {
    bb.log.warn(`Could not announce all-exhausted state of ${thread.id}: ${(error as Error).message}`);
  }
}

const chiefOfStaffDotSchema = z.object({ threadId: z.string().nullable() });

async function isChiefOfStaffThread(bb: BbPluginApi, threadId: string): Promise<boolean> {
  if (typeof bb.sdk.plugins?.callRpc !== "function") return false;
  try {
    const result = await bb.sdk.plugins.callRpc({
      pluginId: "chief-of-staff",
      method: "dot",
      input: {},
      outputSchema: chiefOfStaffDotSchema,
    });
    return result?.threadId === threadId;
  } catch (error) {
    if (!(error instanceof BbHttpError && error.status === 404)) {
      const message = error instanceof Error ? error.message : String(error);
      bb.log.debug(`Could not query chief-of-staff dot RPC; proceeding with normal hand-off: ${message}`);
    }
    return false;
  }
}

const providerRetryDecisionSchema = z
  .object({
    requestId: z.string(),
    decision: z.object({ kind: z.enum(["decline", "retry"]), reason: z.string() }),
  })
  .nullable();

async function waitForProviderRetryDecline(
  bb: BbPluginApi,
  threadId: string,
  requestId: string,
  pollDelaysMs: readonly number[] = [0, 250, 500, 1000, 2000, 3000, 5000],
): Promise<boolean> {
  for (const delay of pollDelaysMs) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "provider-retry",
        method: "decision.get",
        input: { threadId },
        outputSchema: providerRetryDecisionSchema,
      });
      if (result !== null && result.requestId === requestId) {
        return result.decision.kind === "decline";
      }
    } catch {
      return false;
    }
  }
  bb.log.info(`Timed out waiting for provider-retry decision on ${threadId} (${requestId}); skipping external hand-off.`);
  return false;
}

/**
 * Returns the settings and the hand-off itself: the retry listener reads the `quotaHandoff` switch and the short-pause
 * limit, leaves longer pauses and live episodes to this listener, and hands off a short one whose retries ran out.
 */
export function registerQuotaHandoff(bb: BbPluginApi) {
  const settings = bb.settings.define({
    quotaHandoff: {
      type: "boolean",
      label: "Hand off when the pool is out of quota",
      description:
        "When every Antigravity account is out of quota, a visible top-level thread continues in a new thread on the provider below, and the stuck one moves to Settled.",
      default: true,
    },
    quotaHandoffAfterMinutes: {
      type: "number",
      label: "Wait for a short quota pause up to (minutes)",
      description:
        "A visible top-level thread whose pool comes back within this many minutes waits for the reset on Antigravity, and hands off only after a longer pause or its fourth failed retry. 0 hands off at once.",
      default: 15,
    },
    quotaHandoffProvider: { type: "string", label: "Hand-off provider", default: "claude-code" },
    quotaHandoffModel: { type: "string", label: "Hand-off model", default: "claude-opus-5-5" },
    quotaHandoffReasoning: { type: "string", label: "Hand-off reasoning level", default: "medium" },
    quotaHandoffFallbacks: {
      type: "string",
      label: "Hand-off fallback chain",
      description:
        "Optional comma-separated `<providerId>/<model> <reasoningLevel>` targets tried in order after the primary target above when live usage shows a target is out of quota.",
      default: "",
    },
    quotaHandoffAllProviders: {
      type: "boolean",
      label: "Hand off Claude/Codex owner threads on declined quota limits",
      description:
        "When enabled, also hands off visible top-level threads on other providers (Claude Code, Codex) after a rate-limit failure that provider-retry declined.",
      default: false,
    },
  });
  // One failure of a thread is settled at a time: bb announces a failure more than once, and the retry listener asks for
  // the hand-off of a failure this listener left to it. The metadata record turns the later ones into no-ops.
  const settling = new Map<string, Promise<void>>();
  const settle = (thread: ThreadResponse, shortPauseWaits: boolean, externalExhaustion?: PoolExhaustion): Promise<void> => {
    const current = (settling.get(thread.id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => settleFailure(thread, shortPauseWaits, externalExhaustion));
    settling.set(thread.id, current);
    const forget = () => {
      if (settling.get(thread.id) === current) settling.delete(thread.id);
    };
    current.then(forget, forget);
    return current;
  };

  async function readLiveUsage(): Promise<ProviderUsageSnapshot | null> {
    if (typeof bb.sdk.system?.usageLimits !== "function") return null;
    try {
      return await bb.sdk.system.usageLimits({});
    } catch (error) {
      bb.log.warn(`Could not read live provider usage before hand-off; failing open to first target: ${(error as Error).message}`);
      return null;
    }
  }

  async function settleFailure(thread: ThreadResponse, shortPauseWaits: boolean, externalExhaustion?: PoolExhaustion): Promise<void> {
    const config = await settings.get();
    if (!config.quotaHandoff) return;
    // The newest of these is what failed this turn: a prompt error is provider/error (agy-pool's text in `detail`), a
    // start-up error is system/error. A turn request on top means this turn left no error, so an older one cannot count.
    const [failure] = await bb.sdk.threads.events.list({
      threadId: thread.id,
      order: "desc",
      limit: "1",
      types: ["provider/error", "system/error", "client/turn/requested"],
    });
    if (failure === undefined || failure.type === "client/turn/requested") return;
    const data = failure.data as { message?: unknown; detail?: unknown };
    const exhaustion =
      externalExhaustion ?? parsePoolExhaustion([data.message, data.detail].filter((part) => typeof part === "string").join("\n"));
    if (exhaustion === null) return;
    const record = readRecord(await bb.sdk.threads.getPluginMetadata({ threadId: thread.id }));
    if (record?.failureEventId === failure.id) return;
    // A live successor takes every later failure of its episode, a short pause too: waking the source at the reset would
    // put two threads on one task.
    const successorThreadId = await liveSuccessor(bb, thread, record);
    if (successorThreadId !== null && (await forwardToSuccessor(bb, thread, successorThreadId, failure))) {
      await movePinAndSettle(bb, thread, successorThreadId);
      return;
    }
    if (shortPauseWaits && successorThreadId === null && waitsForReset(exhaustion, failure.createdAt, config.quotaHandoffAfterMinutes)) return;

    if (await isChiefOfStaffThread(bb, thread.id)) {
      await bb.sdk.threads.updatePluginMetadata({
        threadId: thread.id,
        set: { [RECORD_KEY]: { failureEventId: failure.id, successorThreadId: null } },
      });
      bb.log.info(`Thread ${thread.id} is the chief-of-staff Dot thread; keeping it in place instead of spawning a hand-off successor.`);
      await announceAllExhausted(bb, thread, exhaustion.resetsAt);
      return;
    }

    const candidates = parseHandoffTargets(
      { providerId: config.quotaHandoffProvider, model: config.quotaHandoffModel, reasoningLevel: config.quotaHandoffReasoning },
      config.quotaHandoffFallbacks,
    );
    const usage = await readLiveUsage();
    const pick = pickHandoffTarget(candidates, usage, thread.providerId, exhaustion.family);
    if (pick === null) {
      bb.log.warn(`Thread ${thread.id} ran out of quota, but no eligible hand-off target is configured.`);
      return;
    }
    if (pick.kind === "all-exhausted") {
      await bb.sdk.threads.updatePluginMetadata({
        threadId: thread.id,
        set: { [RECORD_KEY]: { failureEventId: failure.id, successorThreadId: null } },
      });
      bb.log.warn(`Thread ${thread.id} ran out of quota and every configured hand-off provider is also exhausted.`);
      await announceAllExhausted(bb, thread, earliestIso([pick.nearestReset, exhaustion.resetsAt]));
      return;
    }
    const { target } = pick;

    const execution = await bb.sdk.threads.defaultExecutionOptions({ threadId: thread.id });
    // Claim the failure right before spawning: a crash between the two loses one hand-off rather than doubling it.
    await bb.sdk.threads.updatePluginMetadata({
      threadId: thread.id,
      set: { [RECORD_KEY]: { failureEventId: failure.id, successorThreadId: null } },
    });
    const isCodex = target.providerId === "codex";
    const successor = await bb.sdk.threads.spawn({
      projectId: thread.projectId,
      environment: thread.environmentId === null ? { type: "project-default" } : { type: "reuse", environmentId: thread.environmentId },
      providerId: target.providerId,
      model: target.model,
      reasoningLevel: target.reasoningLevel,
      ...(isCodex ? { serviceTier: "default" } : {}),
      ...(execution === null ? {} : { permissionMode: execution.permissionMode }),
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        reasoningLevel: "explicit",
        ...(isCodex ? { serviceTier: "explicit" as const } : {}),
        ...(execution === null ? {} : { permissionMode: "explicit" as const }),
      },
      input: continuationInput(thread, exhaustion),
      // The owner finds the task by its name in the sidebar; a generated "Continue interrupted task" hid it on 25.11.
      ...(thread.title === null ? {} : { title: thread.title }),
      visibility: "visible",
      pluginMetadata: { [SUCCESSOR_KEY]: { threadId: thread.id, failureEventId: failure.id } },
    });
    await bb.sdk.threads.updatePluginMetadata({
      threadId: thread.id,
      set: { [RECORD_KEY]: { failureEventId: failure.id, successorThreadId: successor.id } },
    });
    bb.log.info(`Thread ${thread.id} ran out of ${thread.providerId} quota; continued in ${successor.id} on ${target.providerId}/${target.model} (${target.reasoningLevel}).`);
    await announce(bb, thread, exhaustion, successor.id, target);
    await movePinAndSettle(bb, thread, successor.id);
  }

  bb.events.on("thread.failed", async ({ thread }) => {
    if (isOwnerThread(thread)) await settle(thread, true);
  });

  bb.events.on("turn.failed", async (event) => {
    const config = await settings.get();
    if (!config.quotaHandoff || !config.quotaHandoffAllProviders) return;
    if (event.errorInfo?.category !== "rate-limit") return;
    let thread: ThreadResponse;
    try {
      thread = await bb.sdk.threads.get({ threadId: event.threadId });
    } catch {
      return;
    }
    if (thread.providerId === ANTIGRAVITY.providerId || !isVisibleTopLevelOwnerThread(thread)) return;
    const declined = await waitForProviderRetryDecline(bb, thread.id, event.requestId);
    if (!declined) return;
    await settle(thread, false, { family: null, resetsAt: null });
  });
  return {
    get: () => settings.get(),
    /** Whether a hand-off episode of this thread is live, so its failures go to the successor rather than a retry. */
    hasLiveSuccessor: async (thread: ThreadResponse) =>
      (await liveSuccessor(bb, thread, readRecord(await bb.sdk.threads.getPluginMetadata({ threadId: thread.id })))) !== null,
    /** Hands off a failure whose short pause the retry listener stopped waiting for. */
    handOff: (thread: ThreadResponse) => settle(thread, false),
  };
}
