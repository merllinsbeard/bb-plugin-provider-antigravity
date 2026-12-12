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

/** A thread the owner works in directly: visible, top level, not started by a plugin. */
export function isOwnerThread(thread: Pick<ThreadResponse, "providerId" | "parentThreadId" | "visibility" | "originPluginId">): boolean {
  return (
    thread.providerId === ANTIGRAVITY.providerId &&
    thread.parentThreadId === null &&
    thread.visibility === "visible" &&
    thread.originPluginId === null
  );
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
  const quota = exhaustion.family === null ? "quota" : `${exhaustion.family} quota`;
  const reset = exhaustion.resetsAt === null ? "" : ` until ${exhaustion.resetsAt}`;
  return [
    mentionText(
      thread,
      "Continue from ",
      "\n\n" +
        `That thread stopped because every Antigravity account is out of ${quota}${reset}; ` +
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
  try {
    await bb.sdk.threads.send({
      threadId: successorThreadId,
      mode: "queue-if-active",
      input: [
        mentionText(thread, "Forwarded from ", " because that thread is out of Antigravity quota; the message it could not take follows."),
        ...input,
      ],
    });
  } catch (error) {
    bb.log.warn(`Could not forward the failed turn of ${thread.id} to ${successorThreadId}: ${(error as Error).message}`);
    return false;
  }
  bb.log.info(`Thread ${thread.id} is still out of Antigravity quota; forwarded its failed turn to ${successorThreadId}.`);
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
async function announce(bb: BbPluginApi, thread: ThreadResponse, exhaustion: PoolExhaustion, successorId: string): Promise<void> {
  const quota = exhaustion.family === null ? "quota" : `${exhaustion.family} quota`;
  const reset = exhaustion.resetsAt === null ? "" : ` until ${exhaustion.resetsAt.slice(0, 10)} ${exhaustion.resetsAt.slice(11, 16)} UTC`;
  try {
    const { channels } = await bb.sdk.plugins.callRpc({
      pluginId: "push-notifications",
      method: "notifications.send",
      input: {
        // bb cuts the title at 80 characters, so the prefix stays short.
        title: `Continues: ${thread.title ?? thread.titleFallback ?? thread.id}`,
        body: `Every Antigravity account is out of ${quota}${reset}. The task goes on in a new thread; open it from here.`,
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
  });
  // One failure of a thread is settled at a time: bb announces a failure more than once, and the retry listener asks for
  // the hand-off of a failure this listener left to it. The metadata record turns the later ones into no-ops.
  const settling = new Map<string, Promise<void>>();
  const settle = (thread: ThreadResponse, shortPauseWaits: boolean): Promise<void> => {
    const current = (settling.get(thread.id) ?? Promise.resolve()).catch(() => undefined).then(() => settleFailure(thread, shortPauseWaits));
    settling.set(thread.id, current);
    const forget = () => {
      if (settling.get(thread.id) === current) settling.delete(thread.id);
    };
    current.then(forget, forget);
    return current;
  };

  async function settleFailure(thread: ThreadResponse, shortPauseWaits: boolean): Promise<void> {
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
    const exhaustion = parsePoolExhaustion([data.message, data.detail].filter((part) => typeof part === "string").join("\n"));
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
    const execution = await bb.sdk.threads.defaultExecutionOptions({ threadId: thread.id });
    // Claim the failure right before spawning: a crash between the two loses one hand-off rather than doubling it.
    await bb.sdk.threads.updatePluginMetadata({
      threadId: thread.id,
      set: { [RECORD_KEY]: { failureEventId: failure.id, successorThreadId: null } },
    });
    const successor = await bb.sdk.threads.spawn({
      projectId: thread.projectId,
      environment: thread.environmentId === null ? { type: "project-default" } : { type: "reuse", environmentId: thread.environmentId },
      providerId: config.quotaHandoffProvider,
      model: config.quotaHandoffModel,
      reasoningLevel: config.quotaHandoffReasoning,
      ...(execution === null ? {} : { permissionMode: execution.permissionMode }),
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        reasoningLevel: "explicit",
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
    bb.log.info(`Thread ${thread.id} ran out of Antigravity quota; continued in ${successor.id}.`);
    await announce(bb, thread, exhaustion, successor.id);
    await movePinAndSettle(bb, thread, successor.id);
  }

  bb.events.on("thread.failed", async ({ thread }) => {
    if (isOwnerThread(thread)) await settle(thread, true);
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
