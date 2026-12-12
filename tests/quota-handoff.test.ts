import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerQuotaHandoff, parsePoolExhaustion } from "../src/quota-handoff.ts";

const POOL_OUT =
  'agy-pool: every Antigravity account is out of Claude/GPT quota. The nearest reset is 2026-11-25T15:02:36.133Z (account "acc5").';

/** Three hours before the reset in POOL_OUT: a long pause, which the hand-off owns. */
const FAILED_AT = Date.parse("2026-11-25T12:02:36.133Z");

type Row = { id: string; type: string; data?: Record<string, unknown> };
type Failure = { id: string; message: string; detail?: string; type?: "system/error" | "provider/error" };
type Setup = {
  settings?: Record<string, string | boolean>;
  /** The error that failed each thread's latest turn, written after that turn's request. */
  errors?: Record<string, Failure>;
  /** A thread's whole event log, oldest first, for cases one error cannot describe. */
  logs?: Record<string, Row[]>;
  /** What the push-notifications plugin does with a notification; it answers ok by default. */
  notify?: (input: unknown) => Promise<unknown>;
  sidebar?: (input: unknown) => Promise<unknown>;
};

/** A plugin host whose thread metadata lives in a map the test owns, so it survives a plugin reload like bb's does. */
function host({
  settings = {},
  errors = {},
  logs = {},
  notify = async () => ({ ok: true, channels: ["mobile"] }),
  sidebar = async () => ({ ok: true }),
}: Setup = {}) {
  const metadata = new Map<string, Record<string, unknown>>();
  /** Threads the owner archived. */
  const archived = new Set<string>();
  const notifications: { pluginId: string; method: string; input: any }[] = [];
  const settled: string[] = [];
  const pinned: string[] = [];
  let spawned = 0;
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
          list: async ({ threadId, types, order, limit, afterSeq }: { threadId: string; types?: string[]; order?: string; limit?: string; afterSeq?: string }) => {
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
          const next = { ...metadata.get(threadId), ...set };
          metadata.set(threadId, next);
          return next;
        },
        defaultExecutionOptions: async () => ({ model: "claude-opus-5-5", permissionMode: "full", reasoningLevel: "medium", serviceTier: "default", source: "client/turn/requested" }),
        spawn: async () => ({ id: `thr_next${++spawned}` }),
        send: async () => ({ ok: true, delivery: "sent" }),
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, archivedAt: archived.has(threadId) ? 1 : null }),
        pin: async ({ threadId }: { threadId: string }) => {
          pinned.push(threadId);
          return { ok: true };
        },
      },
      plugins: {
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) => {
          if (pluginId === "bb-sidebar" && method === "settle") {
            settled.push((input as { threadId: string }).threadId);
            return sidebar(input);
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
  const spawns = () => harness.inspection.sdk.callsTo("threads.spawn").map(([args]) => args as any);
  const sends = () => harness.inspection.sdk.callsTo("threads.send").map(([args]) => args as any);
  return { bb, harness, fail, spawns, sends, metadata, notifications, settled, pinned, archived };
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

  it("follows the plugin settings: target and the off switch", async () => {
    const custom = host({ errors, settings: { quotaHandoffProvider: "codex", quotaHandoffModel: "gpt-6", quotaHandoffReasoning: "high" } });
    await custom.fail({ id: "thr_src" });
    expect(custom.spawns()[0]).toMatchObject({ providerId: "codex", model: "gpt-6", reasoningLevel: "high" });

    const off = host({ errors, settings: { quotaHandoff: false } });
    await off.fail({ id: "thr_src" });
    expect(off.spawns()).toHaveLength(0);
    expect(off.settled).toEqual([]);
  });
});
