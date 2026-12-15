# Google Antigravity Provider for bb

Connects [Google Antigravity](https://antigravity.google) (`agy` CLI) to [bb](https://getbb.app) as a single ACP provider with multi-account quota pooling, per-account proxy routing, and live usage limits inside bb's native usage card.

## Features

- **One provider, N accounts.** Several Google accounts sit behind the single `antigravity` provider in bb's model picker.
- **Automatic quota-aware rotation & failover.** When a new bb thread starts, the launcher reads live 5-hour and weekly quotas across all signed-in accounts (Gemini and Claude/GPT model groups) and picks an account: weekly room that would expire within 48 hours goes first, then an already-started 5-hour window is drained before a fresh one opens, and a fresh window opens on an account that can serve only the thread's model family before one that serves both. Before the first prompt of a new thread, once its model is known, the relay checks the pick again for that family and moves the still-empty session if another account fits better; after that the thread stays put. Ties go to the account with fewer live threads. If the active account runs out of quota mid-session, the relay fails over seamlessly to another account with headroom for that model family (Gemini or Claude/GPT); an account out of one family keeps serving the other. When every account is out of the thread's family, the turn fails with the pool's reason and nearest reset instead of passing agy's refusal off as a reply. An account Google locks behind "Verify your account" (`⚠ Verification Required`) is disabled on the spot and the prompt moves the same way; verify it in a browser, then `agy-pool enable <name>`.
- **Hand-off when the whole pool is out.** A visible top-level thread whose pool comes back within `quotaHandoffAfterMinutes` (15 by default, counted from the failure) waits for that reset on Antigravity and retries 15-45 s after it, so a pause of a minute or two no longer sends the task to another model while the owner keeps writing in the original thread; it hands off after its fourth failed retry. On a longer pause (or immediately when `quotaHandoffAfterMinutes` is `0`) it checks live provider usage (`bb.sdk.system.usageLimits`) across the configured primary target (`quotaHandoffProvider`/`Model`/`Reasoning`) and ordered `quotaHandoffFallbacks` (`<provider>/<model> <effort>`, comma-separated) and continues in a new thread on the first target with quota headroom, moving the stuck thread to the Settled shelf. If every target in the chain is confirmed unavailable or out of quota, it notifies the owner with the nearest reset time instead of spawning a dead successor. Enabling `quotaHandoffAllProviders` (together with cross-provider `quotaHandoffFallbacks`) extends the same quota-aware hand-off to visible top-level Claude Code and Codex threads after a rate-limit failure that `provider-retry` declines.
- **Automatic retries.** bb's own provider-retry cannot read Antigravity failures, so the plugin queues the same durable retry itself. A transient failure (Google out of capacity, a 5xx, a dropped connection, agy restarting during an account swap) is retried on any thread after 15-30 s, doubling per attempt, at most four times. A thread that does not hand off (a child, a workflow worker, a plugin-started thread, or any thread with `quotaHandoff false`) waits out a whole-pool quota pause when the reset is at most `quotaRetryMaxWaitMinutes` away (60 by default, `0` turns this off) and retries 15-45 s after it; a weekly reset fails at once so the parent can fall back. Sign-in, region, plan and proxy errors are never retried. The pending retry is an ordinary queued row: `bb provider-retry status|retry|cancel <thread-id>`.
- **agy's own errors fail the turn.** agy reports a turn it could not run (`⚠ agent executor error`, for example a bb tool whose schema its RE2 regex engine cannot compile) as an ordinary reply. The relay turns it into the turn's error, so the thread shows `error` with agy's text and a parent agent does not take it for a result; the account stays, because every account builds the same toolbox. It is retried only when the text names a transient cause.
- **Sticky thread bindings with shared history.** Each thread stays bound to the account it started on (`~/.local/state/agy-pool/bindings.json`), while conversation stores (`conversations/`, `brain/`, `annotations/`) are shared so threads can fail over without losing history.
- **Isolated accounts, shared config.** Extra accounts run in a narrow `bwrap` bind over `~/.gemini/antigravity-cli` (stored in `~/.local/share/agy-accounts/<name>/`), while `~/.gemini/config` (MCP servers, hooks, skills) and `~/.gemini/AGENTS.md` stay shared. Native skill roots (`.agents/skills`, `.gemini/skills`, `.gemini/antigravity/skills`) are declared for bb's composer.
- **Per-account fail-closed proxy.** Any account can own a dedicated `http`, `https`, or `socks5` proxy. Both agent traffic and quota probes leave through that proxy, while local and tailnet hosts stay direct via `NO_PROXY`. If the proxy goes down or its config is malformed, `agy` refuses to start instead of leaking the host IP.
- **Native bb usage view.** Each pool account appears as its own block in bb's usage panel and `bb settings usage`, showing its Google email, route badge (`default · direct`, `acc2 · proxy`), and live 5h/7d bars for Gemini, Claude/GPT, and Argon. An **All accounts** block on top sums each weekly limit over the pool: its bar is the mean use of the measured accounts, its reset is the earliest one, and its badge says how many accounts were measured.
- **Gemini 4 Neon High by default.** New threads start on Gemini 4 Neon at High reasoning instead of agy's own pick (`src/default-model.ts`).

## Requirements

- `bb` 0.49 or later.
- Google Antigravity CLI (`agy`) installed on the bb host (`PATH`, `~/.local/bin/agy`, or `BB_ANTIGRAVITY_EXECUTABLE`).
- Node.js 22+ (native TypeScript execution for `bin/agy-pool`).
- Linux with `bwrap` (`bubblewrap`) for multi-account isolation (`sudo apt install bubblewrap` on Debian/Ubuntu). A single `default` account works without `bwrap`.

## Install

```sh
bb plugin install git:https://github.com/merllinsbeard/bb-plugin-provider-antigravity.git
```

Or clone the repository locally and install by path (handy if you want `bin/agy-pool` in a fixed location):

```sh
git clone https://github.com/merllinsbeard/bb-plugin-provider-antigravity.git
bb plugin install path:./bb-plugin-provider-antigravity
```

## Setup

### 1. Sign in to the default account

```sh
agy acp --login
```

With one signed-in account the plugin works immediately without probing overhead.

### 2. Add pool accounts (with optional per-account proxies)

Use `bin/agy-pool` from the plugin directory (or symlink it onto your `PATH`):

```sh
# Add an account routed through its own proxy
./bin/agy-pool login acc2 --proxy "http://user:pass@host:port"

# Add an account that probes quota only through `agy -p /usage` (no direct curl API calls)
./bin/agy-pool login ultra --proxy "http://user:pass@host:port" --native-probe

# Add an account without a proxy (direct)
./bin/agy-pool login acc3
```

When `--proxy` is passed, `agy-pool login` saves the proxy URL to `~/.local/share/agy-accounts/<name>/agy-pool-proxy` (mode `0600`), verifies the exit IP and country through that proxy first, and only then starts `agy acp --login` through it. If the proxy check fails, sign-in does not run. Passing `--native-probe` writes `agy-pool-native-probe` (mode `0600`) so quota probes skip direct HTTPS `curl` calls and use only `agy -p /usage` with a 180 s cache.

Supported proxy schemes: `http://`, `https://`, and `socks5://` (credentials allowed).

### 3. Inspect and sync the pool

```sh
./bin/agy-pool list
./bin/agy-pool sync
./bin/agy-pool stats --since 7d        # token and prompt-cache usage; add --json for JSON
./bin/agy-pool disable acc2 "reason"   # take an account out of automatic picking
./bin/agy-pool enable acc2
./bin/agy-pool recheck acc2 gemini-4-neon-high  # resume only after a successful verification retry
```

`list` prints JSON with every account's sign-in state, `disabled` flag, egress route (`direct`, `proxy host:port`, or `unusable`), `probeMode` (`direct` or `native`), bound and live thread counts, and live quota windows; it probes all enabled accounts at once and never probes a disabled one. Each account keeps its last probe for 45 s (180 s for `native` probe mode, 30 s for a failed probe) in its own folder, shared by `list`, the usage panel and thread starts; `list --refresh` measures again. `sync` propagates `settings.json` from the default account to every added pool account, gives each added account its own machine id, and migrates any unshared conversation folders without touching auth tokens or proxy files.

`stats [--since 24h|7d|30d|all] [--json]` (default `24h`) reads agy's own conversation databases read-only, with no proxy in the request path, and reports model calls, input, cache-read, output and thinking tokens, the prompt-cache hit rate, average context, TTFT, generation speed and downgraded calls, overall and per model. It prints numbers and model names only, never conversation text.

### 4. One-shot runs (`agy -p`)

Anything other than `agy-pool acp` runs agy once on the pool, so scripts get the same balancing as threads:

```bash
agy-pool -p "Generate one image of a red apple" --model gemini-3.8-flash-low --output-format json
```

The run starts on the account with the most room for the family of `--model` (all families when it is omitted) and records no thread binding, so a Claude Code thread that shells out to it is never bound to an account. In print mode (`-p`, `--print`, `--prompt`) a run agy refuses for quota runs again on the next account; when agy named a reset ("Resets in …") and the run passed `--model`, the refusing account is also marked for that family until then, so later runs and threads skip it, while a short throttle without a reset only moves this run. Only the last run's stdout reaches the caller, and when no account is left, the caller gets agy's refusal plus the pool's reason (with the nearest reset when the accounts are marked) on stderr. A `stream-json` run (`--input-format` or `--output-format`) talks to its caller line by line, so it gets one run with agy's own stdio and no retry. `AGY_POOL_ACCOUNT` pins the run to one account and turns this off. baoyu-image-gen's `antigravity` provider draws through this path.

### 5. Override account selection (optional)

Set `AGY_POOL_ACCOUNT=<name>` to force a specific account without recording a thread binding.

## Environment variables

- `BB_ANTIGRAVITY_EXECUTABLE` — explicit path to the `agy` binary.
- `AGY_POOL_ACCOUNTS_DIR` — override `~/.local/share/agy-accounts`.
- `AGY_POOL_STATE_DIR` — override `~/.local/state/agy-pool`.
- `AGY_POOL_ACCOUNT` — force one pool account for a single invocation (also reaches a disabled account; a pinned thread is never rebalanced).

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

See [docs/architecture.md](docs/architecture.md) for the full design of the quota reader, account pool, isolation, and fail-closed proxy routing.

## License

MIT
