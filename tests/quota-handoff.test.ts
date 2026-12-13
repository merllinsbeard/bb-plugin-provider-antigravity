import { describe, expect, it } from "vitest";
import { experimental_BbHttpError as BbHttpError } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerQuotaHandoff, parsePoolExhaustion, parseHandoffTargets, pickHandoffTarget } from "../src/quota-handoff.ts";

const POOL_OUT =
  'agy-pool: every Antigravity account is out of Claude/GPT quota. The nearest reset is 2026-11-25T15:02:36.133Z (account "acc5").';

/** Three hours before the reset in POOL_OUT: a long pause, which the hand-off owns. */
const FAILED_AT = Date.parse("2026-11-25T12:02:36.133Z");

type Row = { id: string; type: string; data?: Record<string, unknown> };
type Failure = { id: string; message: string; detail?: string; type?: "system/error" | "provider/error" };
type Setup = {
  settings?: Record<string, string | boolean | number>;
  /** The error that failed each thread's latest turn, written after that turn's request. */
  errors?: Record<string, Failure>;
  /** A thread's whole event log, oldest first, for cases one error cannot describe. */
  logs?: Record<string, Row[]>;
  /** Live provider usage snapshot returned by `sdk.system.usageLimits`. */
  usage?: Record<string, unknown> | (() => Promise<Record<string, unknown>>);
  /** Response returned by `provider-retry` `decision.get` RPC. */
  retryDecision?: (input: unknown) => Promise<unknown>;
  /** Response returned by `chief-of-staff` `dot` RPC. */
  chiefDot?: () => Promise<unknown>;
  /** Extra thread records returned by `threads.get`. */
  threads?: Record<string, Partial<Parameters<typeof makeThreadResponse>[0]>>;
  /** What the push-notifications plugin does with a notification; it answers ok by default. */
  notify?: (input: unknown) => Promise<unknown>;
  sidebar?: (input: unknown) => Promise<unknown>;
};

/** A bb call the test has taken down: the SDK method name and its arguments. */
type Outage = (method: string, args: any) => boolean;
const unreachable = (method: string) => new BbHttpError({ status: 503, code: null, message: `${method}: service unavailable`, body: null });

/** A plugin host whose thread metadata lives in a map the test owns, so it survives a plugin reload like bb's does. */
function host({
  settings = {},
  errors = {},
  logs = {},
  usage,
  retryDecision,
  chiefDot,
  threads = {},
  notify = async () => ({ ok: true, channels: ["mobile"] }),
  sidebar = async () => ({ ok: true }),
}: Setup = {}) {
  const metadata = new Map<string, Record<string, unknown>>();
  /** Threads the owner archived. */
  const archived = new Set<string>();
  const notifications: { pluginId: string; method: string; input: any }[] = [];
  const settled: string[] = [];
  const pinned: string[] = [];
  /** Threads the owner deleted: bb answers 404 for them. */
  const deleted = new Set<string>();
  /** The calls bb fails right now; the test swaps it to start and end an outage. */
  const outage: { failing: Outage } = { failing: () => false };
  const reach = (method: string, args: unknown) => {
    if (outage.failing(method, args)) throw unreachable(method);
  };
  /** Threads this plugin spawned, as bb lists them. */
  const created: { id: string; projectId: string; environmentId: string | null }[] = [];
  const log = (threadId: string): Row[] => {
    if (logs[threadId] !== undefined) return logs[threadId];
    const error = errors[threadId];
    return error === undefined
      ? []
      : [
          { id: `req_${error.id}`, type: "client/turn/requested" },
          { id: error.id, type: error.type ?? "system/error", data: { message: error.message, detail: error.detail } },
        ];
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "provider-antigravity",
    settings,
    sdk: {
      threads: {
        events: {
          // Like bb: oldest first unless `order: "desc"`, filtered by `types`, cut to `limit`.
          list: async (args: { threadId: string; types?: string[]; order?: string; limit?: string; afterSeq?: string }) => {
            reach("threads.events.list", args);
            const { threadId, types, order, limit, afterSeq } = args;
            const rows = log(threadId)
              .map((row, index) => ({ ...row, seq: index + 1, createdAt: FAILED_AT, data: row.data ?? {} }))
              .filter((row) => afterSeq === undefined || row.seq > Number(afterSeq))
              .filter((row) => types === undefined || types.includes(row.type));
            if (order === "desc") rows.reverse();
            return limit === undefined ? rows : rows.slice(0, Number(limit));
          },
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: Record<string, unknown> }) => {
          reach("threads.updatePluginMetadata", set);
          const next = { ...metadata.get(threadId), ...set };
          metadata.set(threadId, next);
          return next;
        },
        defaultExecutionOptions: async () => {
          reach("threads.defaultExecutionOptions", {});
          return { model: "claude-opus-5-5", permissionMode: "full", reasoningLevel: "medium", serviceTier: "default", source: "client/turn/requested" };
        },
        // Like bb: the thread and the metadata it is created with land in one transaction.
        spawn: async (args: { projectId: string; environment: { type: string; environmentId?: string }; pluginMetadata?: Record<string, unknown> }) => {
          reach("threads.spawn", args);
          const id = `thr_next${created.length + 1}`;
          created.push({ id, projectId: args.projectId, environmentId: args.environment.environmentId ?? null });
          if (args.pluginMetadata !== undefined) metadata.set(id, args.pluginMetadata);
          return makeThreadResponse({ id, projectId: args.projectId });
        },
        list: async (args: { projectId?: string; environmentId?: string; originPluginId?: string; archived?: boolean; limit: number; offset?: number }) => {
          reach("threads.list", args);
          const offset = args.offset ?? 0;
          return created
            .filter((thread) => !deleted.has(thread.id))
            .filter((thread) => args.originPluginId === undefined || args.originPluginId === "provider-antigravity")
            .filter((thread) => args.projectId === undefined || thread.projectId === args.projectId)
            .filter((thread) => args.environmentId === undefined || thread.environmentId === args.environmentId)
            .filter((thread) => args.archived === undefined || archived.has(thread.id) === args.archived)
            .slice(offset, offset + args.limit)
            .map((thread) => makeThreadResponse({ ...thread, archivedAt: archived.has(thread.id) ? 1 : null }));
        },
        experimental_listPluginMetadata: async (args: { threadIds: readonly string[] }) => {
          reach("threads.experimental_listPluginMetadata", args);
          return { threads: args.threadIds.filter((id) => metadata.has(id)).map((threadId) => ({ threadId, metadata: metadata.get(threadId) })) };
        },
        send: async () => ({ ok: true, delivery: "sent" }),
        get: async ({ threadId }: { threadId: string }) => {
          reach("threads.get", { threadId });
          if (deleted.has(threadId)) throw new BbHttpError({ status: 404, code: "thread_not_found", message: "Thread not found", body: null });
          return makeThreadResponse({ id: threadId, archivedAt: archived.has(threadId) ? 1 : null, ...threads[threadId] });
        },
        pin: async ({ threadId }: { threadId: string }) => {
          pinned.push(threadId);
          return { ok: true };
        },
      },
      ...(usage === undefined
        ? {}
        : {
            system: {
              usageLimits: async () => (typeof usage === "function" ? usage() : usage),
            },
          }),
      plugins: {
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) => {
          if (pluginId === "bb-sidebar" && method === "settle") {
            settled.push((input as { threadId: string }).threadId);
            return sidebar(input);
          }
          if (pluginId === "provider-retry" && method === "decision.get") {
            return retryDecision ? retryDecision(input) : null;
          }
          if (pluginId === "chief-of-staff" && method === "dot") {
            return chiefDot ? chiefDot() : { threadId: null };
          }
          notifications.push({ pluginId, method, input });
          return notify(input);
        },
      },
    } as never,
  });
  registerQuotaHandoff(bb);
  const fail = (thread: Partial<Parameters<typeof makeThreadResponse>[0]> & { id: string }) =>
    harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ providerId: "antigravity", projectId: "proj_p", environmentId: "env_e", visibility: "visible", ...thread }),
      error: errors[thread.id]?.message ?? null,
    });
  const failTurn = (event: { threadId: string; requestId: string; errorInfo: { category: string } | null }) =>
    harness.behavior.emitThreadEvent("turn.failed", {
      attemptNumber: 1,
      ...event,
    } as never);
  const spawns = () => harness.inspection.sdk.callsTo("threads.spawn").map(([args]) => args as any);
  const sends = () => harness.inspection.sdk.callsTo("threads.send").map(([args]) => args as any);
  return { bb, harness, fail, failTurn, spawns, sends, metadata, notifications, settled, pinned, archived, deleted, outage, created };
}

describe("parsePoolExhaustion", () => {
  it("reads the family and nearest reset from the pool's message, wherever it sits", () => {
    expect(parsePoolExhaustion(POOL_OUT)).toEqual({ family: "Claude/GPT", resetsAt: "2026-11-25T15:02:36.133Z" });
    expect(parsePoolExhaustion(`ACP agent "agy-pool" exited (code 1, signal null): agy-pool: every Antigravity account is out of quota.`)).toEqual({
      family: null,
      resetsAt: null,
    });
    expect(parsePoolExhaustion("⚠ Individual quota reached. Resets in 3h.")).toBeNull();
  });
});

describe("quota hand-off", () => {
  const errors = { thr_src: { id: "evt_1", message: POOL_OUT } };

  it("continues a visible top-level thread on Claude Code Opus medium in the same environment", async () => {
    const { fail, spawns, metadata } = host({ errors });
    await fail({ id: "thr_src", title: "Fix the thing" });

    const [spawn] = spawns();
    expect(spawns()).toHaveLength(1);
    expect(spawn).toMatchObject({
      projectId: "proj_p",
      environment: { type: "reuse", environmentId: "env_e" },
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "medium",
      permissionMode: "full",
    });
    const [input] = spawn.input;
    expect(input.text).toMatch(/^Continue from @thread:thr_src\n\n.*out of Claude\/GPT quota until 2026-11-25T15:02:36\.133Z/);
    expect(input.mentions[0]).toMatchObject({ start: 14, end: 14 + "@thread:thr_src".length, resource: { kind: "thread", threadId: "thr_src" } });
    expect(metadata.get("thr_src")).toEqual({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: "thr_next1" } });
  });

  it("names the successor after the failed thread and sends a notification that opens the successor", async () => {
    const { fail, spawns, notifications } = host({ errors });
    await fail({ id: "thr_src", title: "Пост с отзывами" });

    expect(spawns()[0].title).toBe("Пост с отзывами");
    expect(notifications).toEqual([
      {
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: "Continues: Пост с отзывами",
          body: "Every Antigravity account is out of Claude/GPT quota until 2026-11-25 15:02 UTC. The task goes on in a new thread; open it from here.",
          threadId: "thr_next1",
        },
      },
    ]);
  });

  it("keeps the hand-off when no notification channel takes the notice", async () => {
    const { fail, spawns, metadata } = host({ errors, notify: async () => Promise.reject(new Error("rpc failed")) });
    // The harness collects handler errors instead of throwing them; the hand-off must leave none.
    expect(await fail({ id: "thr_src", title: null })).toEqual({ errors: [] });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).not.toHaveProperty("title");
    expect(metadata.get("thr_src")).toEqual({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: "thr_next1" } });
  });

  it("files the stuck thread in Settled once the successor has the task", async () => {
    const { fail, settled, pinned } = host({ errors });
    await fail({ id: "thr_src" });
    expect(settled).toEqual(["thr_src"]);
    expect(pinned).toEqual([]);
  });

  it("moves a pin to the successor, since settling unpins the stuck thread", async () => {
    const { fail, pinned } = host({ errors });
    await fail({ id: "thr_src", pinnedAt: 1 });
    expect(pinned).toEqual(["thr_next1"]);
  });

  it("keeps the hand-off when the sidebar cannot settle the thread", async () => {
    const { fail, spawns, metadata, notifications } = host({
      errors,
      sidebar: async () => Promise.reject(new Error("Cannot settle while a child is working or waiting for input")),
    });
    expect(await fail({ id: "thr_src" })).toEqual({ errors: [] });
    expect(spawns()).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(metadata.get("thr_src")).toEqual({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: "thr_next1" } });
  });

  it("hands off a mid-session failure, which bb records as provider/error with the pool message in detail", async () => {
    const { fail, spawns, metadata } = host({
      errors: { thr_src: { id: "evt_p", type: "provider/error", message: "Provider error", detail: POOL_OUT } },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0].input[0].text).toContain("out of Claude/GPT quota until 2026-11-25T15:02:36.133Z");
    expect(metadata.get("thr_src")).toEqual({ quotaHandoff: { failureEventId: "evt_p", successorThreadId: "thr_next1" } });
  });

  it("ignores an exhaustion error from an earlier turn when the latest turn failed otherwise", async () => {
    const stale: Row[] = [
      { id: "req_1", type: "client/turn/requested" },
      { id: "evt_old", type: "system/error", data: { message: "Command thread.start failed", detail: POOL_OUT } },
      { id: "req_2", type: "client/turn/requested" },
    ];
    const { fail, spawns } = host({
      logs: {
        thr_unrelated: [...stale, { id: "evt_new", type: "provider/error", data: { message: "Provider error", detail: "agy exited during account swap" } }],
        thr_no_error: stale,
      },
    });
    await fail({ id: "thr_unrelated" });
    await fail({ id: "thr_no_error" });
    expect(spawns()).toHaveLength(0);
  });

  it("hands off a start-up failure, whose pool message sits in the error detail", async () => {
    const { fail, spawns } = host({
      errors: { thr_src: { id: "evt_1", message: "Command thread.start failed", detail: `ACP agent exited (code 1, signal null): ${POOL_OUT}` } },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
  });

  it("leaves child, hidden and plugin-started threads, other providers and other failures alone", async () => {
    const { fail, spawns } = host({
      errors: {
        thr_child: { id: "e1", message: POOL_OUT },
        thr_hidden: { id: "e2", message: POOL_OUT },
        thr_plugin: { id: "e3", message: POOL_OUT },
        thr_codex: { id: "e4", message: POOL_OUT },
        thr_other: { id: "e5", message: "agy exited during account swap" },
      },
    });
    await fail({ id: "thr_child", parentThreadId: "thr_parent" });
    await fail({ id: "thr_hidden", visibility: "hidden" });
    await fail({ id: "thr_plugin", originPluginId: "bb-recap" });
    await fail({ id: "thr_codex", providerId: "codex" });
    await fail({ id: "thr_other" });
    expect(spawns()).toHaveLength(0);
  });

  it("hands off one failure once, also after the plugin reloads", async () => {
    const { harness, fail, spawns } = host({ errors });
    await Promise.all([fail({ id: "thr_src" }), fail({ id: "thr_src" })]);
    await harness.lifecycle.reload((next) => {
      registerQuotaHandoff(next);
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
  });

  /** One failed turn as bb logs it: the request, the pool's error, the failed completion. */
  const failedTurn = (n: number, input: Record<string, unknown> = {}): Row[] => [
    { id: `req_${n}`, type: "client/turn/requested", data: { input: [{ type: "text", text: `turn ${n}` }], ...input } },
    { id: `evt_${n}`, type: "provider/error", data: { message: "Provider error", detail: POOL_OUT } },
    { id: `done_${n}`, type: "turn/completed", data: { status: "failed" } },
  ];
  const completedTurn = (n: number): Row[] => [
    { id: `req_${n}`, type: "client/turn/requested", data: { input: [{ type: "text", text: `turn ${n}` }] } },
    { id: `done_${n}`, type: "turn/completed", data: { status: "completed" } },
  ];

  // 26.11: every child failure woke the out-of-quota orchestrator, each wake failed, and each failure got its own
  // successor; three Claude threads took the same work within three minutes.
  it("sends later failures to the same successor while the thread has not worked since the hand-off", async () => {
    const log = failedTurn(1);
    const { fail, spawns, sends, metadata } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...failedTurn(2, { source: "tell", initiator: "system" }));
    await fail({ id: "thr_src" });
    log.push(...failedTurn(3, { source: "tell", initiator: "user" }));
    await fail({ id: "thr_src" });

    expect(spawns()).toHaveLength(1);
    expect(sends().map((send) => send.threadId)).toEqual(["thr_next1", "thr_next1"]);
    expect(JSON.stringify(sends()[0].input)).toContain("turn 2");
    expect(JSON.stringify(sends()[1].input)).toContain("turn 3");
    expect(metadata.get("thr_src")).toMatchObject({ quotaHandoff: { failureEventId: "evt_3", successorThreadId: "thr_next1" } });
  });

  it("files the source in Settled again after each forwarded failure", async () => {
    const log = failedTurn(1);
    const { fail, settled } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...failedTurn(2, { source: "tell", initiator: "user" }));
    await fail({ id: "thr_src" });
    expect(settled).toEqual(["thr_src", "thr_src"]);
  });

  it("starts a new successor when the thread completed a turn after the hand-off", async () => {
    const log = failedTurn(1);
    const { fail, spawns, sends } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...completedTurn(2), ...failedTurn(3));
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(2);
    expect(sends()).toHaveLength(0);
  });

  it("starts a new successor when the owner archived the previous one", async () => {
    const log = failedTurn(1);
    const { fail, spawns, sends, archived } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    archived.add("thr_next1");
    log.push(...failedTurn(2));
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(2);
    expect(sends()).toHaveLength(0);
  });

  it("does not send the successor's own message back to it", async () => {
    const log = failedTurn(1);
    const { fail, spawns, sends } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...failedTurn(2, { source: "tell", initiator: "agent", senderThreadId: "thr_next1" }));
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(sends()).toHaveLength(0);
  });

  // An unreadable successor is not a missing one: on a long pause the old fallback started another thread on the task.
  it("starts no second successor while the live one cannot be read, and forwards once bb answers", async () => {
    const log = failedTurn(1);
    const { fail, created, sends, metadata, outage } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...failedTurn(2));
    outage.failing = (method) => method === "threads.get";
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(sends()).toHaveLength(0);
    expect(metadata.get("thr_src")).toMatchObject({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: "thr_next1" } });

    outage.failing = () => false;
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(sends().map((send) => send.threadId)).toEqual(["thr_next1"]);
  });

  it.each<[string, Outage]>([
    ["the failed turn's request cannot be read", (method, args) => method === "threads.events.list" && args.beforeSeq !== undefined],
    ["the claim on the failure cannot be written once", (method, args) => method === "threads.updatePluginMetadata" && args.quotaHandoff?.failureEventId === "evt_2"],
  ])("starts no second successor when %s, and forwards once bb answers", async (_, failing) => {
    let failed = false;
    const once: Outage = (method, args) => !failed && (failed = failing(method, args));
    const log = failedTurn(1);
    const { fail, created, sends, metadata, outage } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...failedTurn(2));
    outage.failing = once;
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(sends()).toHaveLength(0);
    expect(metadata.get("thr_src")).toMatchObject({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: "thr_next1" } });

    outage.failing = () => false;
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(sends().map((send) => send.threadId)).toEqual(["thr_next1"]);
  });

  it("starts no second successor while the source's history since the hand-off cannot be read", async () => {
    const log = failedTurn(1);
    const { fail, created, sends, outage } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    log.push(...failedTurn(2));
    outage.failing = (method, args) => method === "threads.events.list" && args.types.includes("turn/completed");
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(sends()).toHaveLength(0);
  });

  it("starts a new successor when the owner deleted the previous one", async () => {
    const log = failedTurn(1);
    const { fail, created, sends, deleted } = host({ logs: { thr_src: log } });
    await fail({ id: "thr_src" });
    deleted.add("thr_next1");
    log.push(...failedTurn(2));
    await fail({ id: "thr_src" });
    expect(created.map((thread) => thread.id)).toEqual(["thr_next1", "thr_next2"]);
    expect(sends()).toHaveLength(0);
  });

  it("forwards to a successor whose hand-off could not be recorded instead of starting another", async () => {
    const log = failedTurn(1);
    const { fail, created, sends, metadata, outage } = host({ logs: { thr_src: log } });
    outage.failing = (method, args) => method === "threads.updatePluginMetadata" && args.quotaHandoff?.successorThreadId != null;
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(metadata.get("thr_src")).toEqual({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: null } });

    outage.failing = () => false;
    log.push(...failedTurn(2));
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
    expect(sends().map((send) => send.threadId)).toEqual(["thr_next1"]);
    expect(metadata.get("thr_src")).toEqual({ quotaHandoff: { failureEventId: "evt_2", successorThreadId: "thr_next1" } });
  });

  it("claims a failure only once it is ready to spawn, so a failed read before that leaves it to the next announcement", async () => {
    const { fail, created, metadata, outage } = host({ errors });
    outage.failing = (method) => method === "threads.defaultExecutionOptions";
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(0);
    expect(metadata.get("thr_src")).toBeUndefined();

    outage.failing = () => false;
    await fail({ id: "thr_src" });
    expect(created).toHaveLength(1);
  });

  it("does not repeat a spawn whose outcome is unknown for the same failure", async () => {
    const { fail, spawns, created, outage } = host({ errors });
    outage.failing = (method) => method === "threads.spawn";
    await fail({ id: "thr_src" });
    outage.failing = () => false;
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(created).toHaveLength(0);
  });

  it("starts a successor for a later failure when the earlier spawn created none", async () => {
    const log = failedTurn(1);
    const { fail, created, sends, outage } = host({ logs: { thr_src: log } });
    outage.failing = (method) => method === "threads.spawn";
    await fail({ id: "thr_src" });
    outage.failing = () => false;
    log.push(...failedTurn(2));
    await fail({ id: "thr_src" });
    expect(created.map((thread) => thread.id)).toEqual(["thr_next1"]);
    expect(sends()).toHaveLength(0);
  });

  it("follows the plugin settings: target and the off switch", async () => {
    const custom = host({ errors, settings: { quotaHandoffProvider: "codex", quotaHandoffModel: "gpt-6", quotaHandoffReasoning: "high" } });
    await custom.fail({ id: "thr_src" });
    expect(custom.spawns()[0]).toMatchObject({ providerId: "codex", model: "gpt-6", reasoningLevel: "high", serviceTier: "default" });

    const off = host({ errors, settings: { quotaHandoff: false } });
    await off.fail({ id: "thr_src" });
    expect(off.spawns()).toHaveLength(0);
    expect(off.settled).toEqual([]);
  });

  it("parses and deduplicates quotaHandoffFallbacks while ignoring malformed entries", () => {
    const targets = parseHandoffTargets(
      { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
      "codex/gpt-6.3-astra medium, claude-code/claude-opus-5-5 medium, badline, antigravity/claude-opus-5-5 medium",
    );
    expect(targets).toEqual([
      { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
      { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium" },
      { providerId: "antigravity", model: "claude-opus-5-5", reasoningLevel: "medium" },
    ]);
  });

  it("skips a 100%-exhausted primary target (even when a sub-model window like Fable has headroom) and picks the first live fallback", async () => {
    const { fail, spawns } = host({
      errors,
      settings: {
        quotaHandoffProvider: "claude-code",
        quotaHandoffModel: "claude-opus-5-5",
        quotaHandoffReasoning: "medium",
        quotaHandoffFallbacks: "codex/gpt-6.3-astra medium, antigravity/claude-opus-5-5 medium",
      },
      usage: {
        "claude-code": {
          status: "ok",
          windows: [
            { label: "Weekly limit", usedPercent: 100, resetsAt: "2026-12-17T09:59:59Z" },
            { label: "Fable", usedPercent: 14, model: "fable", resetsAt: "2026-12-17T09:59:59Z" },
          ],
        },
        codex: {
          status: "ok",
          windows: [{ label: "Weekly limit", usedPercent: 25, resetsAt: "2026-12-19T06:12:08Z" }],
        },
      },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).toMatchObject({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium", serviceTier: "default" });
  });

  it("falls back to antigravity 3p Claude bucket when Gemini exhausted and Claude+Codex are both at 100%", async () => {
    const geminiOut = {
      thr_src: {
        id: "evt_g",
        message: 'agy-pool: every Antigravity account is out of Gemini quota. The nearest reset is 2026-12-20T18:06:05Z (account "ultra").',
      },
    };
    const { fail, spawns } = host({
      errors: geminiOut,
      settings: {
        quotaHandoffProvider: "codex",
        quotaHandoffModel: "gpt-6.3-astra",
        quotaHandoffReasoning: "medium",
        quotaHandoffFallbacks: "claude-code/claude-opus-5-5 medium, antigravity/claude-opus-5-5 medium",
      },
      usage: {
        codex: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: "2026-12-19T06:12:08Z" }] },
        "claude-code": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: "2026-12-17T09:59:59Z" }] },
        antigravity: {
          status: "ok",
          windows: [
            { id: "ultra:gemini-weekly", label: "ultra 7d · Gemini", usedPercent: 100, resetsAt: "2026-12-20T18:06:05Z" },
            { id: "ultra:3p-weekly", label: "ultra 7d · Claude/GPT", usedPercent: 0, resetsAt: null },
          ],
        },
      },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).toMatchObject({ providerId: "antigravity", model: "claude-opus-5-5", reasoningLevel: "medium" });
  });

  it("does not spawn a doomed successor when every candidate is confirmed exhausted, and reports the earliest reset including the source thread", async () => {
    const geminiSoon = {
      thr_src: {
        id: "evt_soon",
        message: 'agy-pool: every Antigravity account is out of Gemini quota. The nearest reset is 2026-12-13T23:06:05Z (account "ultra").',
      },
    };
    const { fail, spawns, notifications } = host({
      errors: geminiSoon,
      settings: {
        quotaHandoffAfterMinutes: 0,
        quotaHandoffProvider: "codex",
        quotaHandoffModel: "gpt-6.3-astra",
        quotaHandoffReasoning: "medium",
        quotaHandoffFallbacks: "claude-code/claude-opus-5-5 medium",
      },
      usage: {
        codex: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: "2026-12-19T06:12:08Z" }] },
        "claude-code": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: "2026-12-17T09:59:59Z" }] },
      },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].input.title).toContain("All quotas exhausted");
    expect(notifications[0].input.body).toContain("2026-12-13 23:06 UTC");
  });

  it("fails open to a candidate whose per-provider usage entry returned status: 'error'", async () => {
    const { fail, spawns } = host({
      errors,
      settings: {
        quotaHandoffProvider: "claude-code",
        quotaHandoffModel: "claude-opus-5-5",
        quotaHandoffReasoning: "medium",
        quotaHandoffFallbacks: "codex/gpt-6.3-astra medium",
      },
      usage: {
        "claude-code": { status: "error", message: "usage lookup timed out" },
        codex: { status: "error", message: "usage lookup timed out" },
      },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium" });
  });

  it("fails open to the first eligible target when usageLimits throws", async () => {
    const { fail, spawns } = host({
      errors,
      settings: {
        quotaHandoffProvider: "codex",
        quotaHandoffModel: "gpt-6.3-astra",
        quotaHandoffReasoning: "medium",
      },
      usage: async () => {
        throw new Error("usage collector down");
      },
    });
    await fail({ id: "thr_src" });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).toMatchObject({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" });
  });

  it("hands off Claude/Codex owner threads when quotaHandoffAllProviders is enabled and provider-retry declines", async () => {
    const claudeErr = { thr_claude: { id: "evt_c", message: "You have reached your weekly usage limit." } };
    const { failTurn, spawns, settled } = host({
      errors: claudeErr,
      threads: { thr_claude: { providerId: "claude-code", visibility: "visible", parentThreadId: null, originPluginId: null } },
      settings: {
        quotaHandoffAllProviders: true,
        quotaHandoffProvider: "codex",
        quotaHandoffModel: "gpt-6.3-astra",
        quotaHandoffReasoning: "medium",
        quotaHandoffFallbacks: "antigravity/gemini-4-neon high, claude-code/claude-opus-5-5 medium",
      },
      retryDecision: async () => ({ requestId: "req_1", decision: { kind: "decline", reason: "beyond-maximum-wait" } }),
      usage: {
        codex: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: "2026-12-19T06:12:08Z" }] },
        antigravity: { status: "ok", windows: [{ id: "ultra:gemini-weekly", label: "ultra 7d · Gemini", usedPercent: 1, resetsAt: "2026-12-20T18:06:05Z" }] },
      },
    });
    await failTurn({ threadId: "thr_claude", requestId: "req_1", errorInfo: { category: "rate-limit" } });
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).toMatchObject({ providerId: "antigravity", model: "gemini-4-neon", reasoningLevel: "high" });
    expect(settled).toEqual(["thr_claude"]);
  });

  it("stands down on Claude/Codex rate-limit failures when provider-retry queued a retry", async () => {
    const claudeErr = { thr_claude: { id: "evt_c", message: "Rate limit" } };
    const { failTurn, spawns } = host({
      errors: claudeErr,
      threads: { thr_claude: { providerId: "claude-code", visibility: "visible", parentThreadId: null, originPluginId: null } },
      settings: {
        quotaHandoffAllProviders: true,
        quotaHandoffFallbacks: "antigravity/gemini-4-neon high",
      },
      retryDecision: async () => ({ requestId: "req_1", decision: { kind: "retry", reason: "resets in 30m" } }),
    });
    await failTurn({ threadId: "thr_claude", requestId: "req_1", errorInfo: { category: "rate-limit" } });
    expect(spawns()).toHaveLength(0);
  });

  it("pickHandoffTarget skips antigravity 3p when Claude/GPT itself exhausted", () => {
    const targets = parseHandoffTargets(
      { providerId: "antigravity", model: "claude-opus-5-5", reasoningLevel: "medium" },
      "antigravity/gemini-4-neon high",
    );
    const pick = pickHandoffTarget(targets, null, "antigravity", "Claude/GPT");
    expect(pick).toEqual({ kind: "target", target: { providerId: "antigravity", model: "gemini-4-neon", reasoningLevel: "high" } });
  });

  it("keeps the chief-of-staff Dot thread in place on exhaustion, notifies once, and stays idempotent", async () => {
    const { harness, fail, spawns, settled, pinned, notifications, metadata } = host({
      errors: { thr_dot: { id: "evt_1", message: POOL_OUT } },
      chiefDot: async () => ({ threadId: "thr_dot" }),
    });
    expect(await fail({ id: "thr_dot", title: "Dot", pinnedAt: 1 })).toEqual({ errors: [] });

    expect(spawns()).toHaveLength(0);
    expect(settled).toEqual([]);
    expect(pinned).toEqual([]);
    expect(metadata.get("thr_dot")).toEqual({ quotaHandoff: { failureEventId: "evt_1", successorThreadId: null } });
    expect(notifications).toEqual([
      {
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: "All quotas exhausted: Dot",
          body: "Every configured hand-off provider is currently unavailable or out of quota. Nearest reset: 2026-11-25 15:02 UTC.",
          threadId: "thr_dot",
        },
      },
    ]);

    await fail({ id: "thr_dot", title: "Dot", pinnedAt: 1 });
    await harness.lifecycle.reload((next) => {
      registerQuotaHandoff(next);
    });
    await fail({ id: "thr_dot", title: "Dot", pinnedAt: 1 });
    expect(spawns()).toHaveLength(0);
    expect(notifications).toHaveLength(1);
  });

  it("hands off normally when chief-of-staff dot RPC names a different thread", async () => {
    const { fail, spawns, settled, notifications } = host({
      errors,
      chiefDot: async () => ({ threadId: "thr_other" }),
    });
    expect(await fail({ id: "thr_src", title: "Regular task" })).toEqual({ errors: [] });

    expect(spawns()).toHaveLength(1);
    expect(settled).toEqual(["thr_src"]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].input.threadId).toBe("thr_next1");
  });

  it("fails open to normal hand-off when chief-of-staff dot RPC throws or is unavailable", async () => {
    const { fail, spawns, settled } = host({
      errors,
      chiefDot: async () => Promise.reject(new Error("plugin chief-of-staff is disabled")),
    });
    expect(await fail({ id: "thr_src", title: "Regular task" })).toEqual({ errors: [] });

    expect(spawns()).toHaveLength(1);
    expect(settled).toEqual(["thr_src"]);
  });
});
