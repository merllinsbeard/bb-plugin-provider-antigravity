import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAgyBinary } from "../usage/probe.ts";
import {
  DEFAULT_ACCOUNT,
  account as readAccount,
  accountCommand,
  isAuthenticated,
  isUsable,
  listAccounts,
  parseAccountName,
  poolPaths,
  setDisabled,
  verificationPause,
  setNativeProbe,
  sharedGeminiConfigStatus,
  syncAccountConfig,
  type Account,
  type AccountName,
  type Command,
} from "./account.ts";
import { PROXY_FILE, parseProxyUrl, type ProxyRoute } from "./egress.ts";
import { liveThreadCounts, readBindings } from "./bindings.ts";
import { clearExhausted, exhaustionFile, markExhausted, readExhausted } from "./exhaustion.ts";
import { parseModelFamily } from "./family.ts";
import { resolveAccount } from "./launcher.ts";
import { candidateQuota } from "./pick.ts";
import { probeAccount } from "./probe-account.ts";
import { clearQuotaCache } from "./quota-cache.ts";
import { SINCE_WINDOWS, formatReport, parseSince, scanConversations, type Since } from "./stats.ts";

const home = os.homedir();
const paths = poolPaths(process.env, home);
const locateBinary = () => resolveAgyBinary(process.env, home);

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function requireAgy(): string {
  return locateBinary() ?? fail("agy-pool: agy is not installed (set BB_ANTIGRAVITY_EXECUTABLE or put agy on PATH).");
}

function printPrefix({ command, args, env }: Command): void {
  const exports = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  process.stdout.write([...exports, "--", command, ...args].join("\n"));
}

const IP_CHECK_URL = "http://ip-api.com/json?fields=status,countryCode,query";

function checkProxy(name: string, route: ProxyRoute): void {
  const quote = (value: string) => `"${value.replace(/[\\"]/g, "\\$&")}"`;
  const run = spawnSync("curl", ["--silent", "--show-error", "--max-time", "20", "--config", "-"], {
    input: `proxy = ${quote(route.url)}\nurl = ${quote(IP_CHECK_URL)}\n`,
    encoding: "utf8",
  });
  let exit: { query?: string; countryCode?: string } | null = null;
  try {
    exit = run.status === 0 ? JSON.parse(run.stdout) : null;
  } catch {}
  if (!exit?.query)
    fail(
      `agy-pool: proxy ${route.endpoint} for account "${name}" does not work (${run.stderr.trim() || run.error?.message || "no answer"}). ` +
        `It is saved in ${PROXY_FILE}; the sign-in did not start.`,
    );
  process.stderr.write(`agy-pool: account "${name}" goes out through ${route.endpoint} as ${exit.query} (${exit.countryCode ?? "unknown country"}).\n`);
}

/**
 * `resolve <pid> [<refused accounts|-> <reset ms> [<family>]]`, the refused
 * accounts comma-separated with the one that just refused first. The family
 * comes last so relays started before it existed, which pass one refused
 * account and the reset, still move off that account.
 */
async function resolve(pidArg: string | undefined, rest: readonly string[]): Promise<void> {
  const pid = Number(pidArg);
  if (!Number.isInteger(pid) || pid <= 0) fail("agy-pool: resolve needs the launcher pid.");
  const [rawAccount, rawMs, rawFamily] = rest;
  const family = parseModelFamily(rawFamily ?? "");
  const refused = (rawAccount ?? "").split(",").flatMap((raw) => parseAccountName(raw) ?? []);
  const resetMs = Number(rawMs);
  const marks = exhaustionFile(paths.bindingsFile);
  if (family !== null && refused[0] !== undefined && Number.isFinite(resetMs) && resetMs > 0) {
    markExhausted(marks, refused[0], family, new Date(Date.now() + resetMs));
    // The cached reading predates the refusal; a stale-mark check must not take it as live room.
    const refusing = listAccounts(paths).find((account) => account.name === refused[0]);
    if (refusing !== undefined) clearQuotaCache(refusing.dir);
  }
  const agy = requireAgy();
  const resolution = await resolveAccount(
    {
      paths,
      readQuota: async (account) => candidateQuota(await probeAccount(paths, account, () => agy)),
      exhausted: readExhausted(marks, new Date()),
      clearExhausted: (entries) => {
        clearExhausted(marks, entries);
        process.stderr.write(
          `agy-pool: live quota shows room again; cleared stale ${entries.map(({ account, family }) => `${family} mark of "${account}"`).join(", ")}.\n`,
        );
      },
    },
    {
      threadId: process.env.BB_THREAD_ID || null,
      requestedAccount: process.env.AGY_POOL_ACCOUNT || null,
      pid,
      family,
      refused,
      oneShot: process.env.AGY_POOL_ONE_SHOT === "1",
      rebalance: process.env.AGY_POOL_REBALANCE === "1",
    },
  );
  if (!resolution.ok) fail(resolution.message);
  syncAccountConfig(paths, resolution.account);
  const command = accountCommand(paths, resolution.account, agy, [], { shareConversations: true });
  printPrefix({ ...command, env: { ...command.env, AGY_POOL_RESOLVED: resolution.account.name } });
}

const LOGIN_USAGE = "agy-pool: usage `agy-pool login <name> [--proxy <url>] [--native-probe]`; a name is 1-16 of a-z, 0-9, _ and -.";

function parseLoginArgs(args: readonly string[]): {
  readonly name: AccountName;
  readonly proxy: ProxyRoute | null;
  readonly nativeProbe: boolean;
} {
  const [raw, ...flags] = args;
  const name = parseAccountName(raw ?? "") ?? fail(LOGIN_USAGE);
  let proxyArg: string | undefined;
  let nativeProbe = false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--proxy") {
      if (proxyArg !== undefined || i + 1 >= flags.length) fail(LOGIN_USAGE);
      proxyArg = flags[++i]!;
    } else if (flag === "--native-probe") {
      if (nativeProbe) fail(LOGIN_USAGE);
      nativeProbe = true;
    } else {
      fail(LOGIN_USAGE);
    }
  }
  const proxy = proxyArg === undefined ? null : parseProxyUrl(proxyArg);
  if (proxy?.kind === "invalid") fail(`agy-pool: the proxy URL ${proxy.problem}.`);
  return { name, proxy, nativeProbe };
}

function prepareLogin(args: readonly string[]): void {
  const { name, proxy, nativeProbe } = parseLoginArgs(args);
  const agy = requireAgy();
  const dir = name === DEFAULT_ACCOUNT ? paths.agyStateDir : path.join(paths.accountsRoot, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (proxy !== null) {
    const file = path.join(dir, PROXY_FILE);
    writeFileSync(file, `${proxy.url}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  const account = readAccount(name, dir);
  if (nativeProbe) setNativeProbe(account, true);
  if (!isUsable(account)) fail(`agy-pool: account "${name}" is unusable: ${account.egress.problem}`);
  syncAccountConfig(paths, account);
  if (account.egress.kind === "proxy") checkProxy(name, account.egress);
  printPrefix(accountCommand(paths, account, agy, []));
}

function describeEgress(account: Account): string {
  switch (account.egress.kind) {
    case "direct":
      return "direct";
    case "proxy":
      return `proxy ${account.egress.endpoint}`;
    case "invalid":
      return "unusable";
  }
}

const LIST_USAGE = "agy-pool: usage `agy-pool list [--refresh]`.";

/** `list [--refresh]`: every account with its state and quota; `--refresh` measures past each account's cached probe. */
async function list(args: readonly string[]): Promise<void> {
  if (args.some((arg) => arg !== "--refresh")) fail(LIST_USAGE);
  const refresh = args.includes("--refresh");
  const bindings = readBindings(paths.bindingsFile);
  const live = liveThreadCounts(bindings);
  const accounts = await Promise.all(
    listAccounts(paths).map(async (account) => {
      const outcome = await probeAccount(paths, account, locateBinary, { refresh });
      return {
        name: account.name,
        dir: account.dir,
        egress: describeEgress(account),
        probeMode: account.probeMode,
        authenticated: isAuthenticated(account),
        disabled: account.disabled,
        ...(account.disabledReason === null ? {} : { disabledReason: account.disabledReason }),
        boundThreads: [...bindings.values()].filter((binding) => binding.account === account.name).length,
        liveThreads: live.get(account.name) ?? 0,
        quota: outcome.ok ? outcome.reading.windows : null,
        ...(outcome.ok ? {} : { quotaStatus: outcome.failure }),
      };
    }),
  );
  process.stdout.write(`${JSON.stringify({ bindingsFile: paths.bindingsFile, accounts }, null, 2)}\n`);
}

const STATS_USAGE = `agy-pool: usage \`agy-pool stats [--since ${Object.keys(SINCE_WINDOWS).join("|")}] [--json]\`.`;

/** `stats [--since 24h|7d|30d|all] [--json]`: token and cache usage from the shared conversation store. */
function stats(args: readonly string[]): void {
  let since: Since = "24h";
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--json") json = true;
    else if (flag === "--since") since = parseSince(args[++i] ?? "") ?? fail(STATS_USAGE);
    else fail(STATS_USAGE);
  }
  const report = scanConversations(path.join(paths.agyStateDir, "conversations"), since);
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
}

function syncAll(): void {
  const accounts = listAccounts(paths).map((account) => syncAccountConfig(paths, account));
  const sharedRoot = path.join(home, ".gemini");
  process.stdout.write(`${JSON.stringify({ sharedRoot, sharedFiles: sharedGeminiConfigStatus(home), accounts }, null, 2)}\n`);
}

function recheck(name: string | undefined, model: string | undefined): void {
  if (!name || !model) fail("Usage: agy-pool recheck <account> <model>");
  const account = listAccounts(paths).find((candidate) => candidate.name === name) ?? fail("Unknown account");
  const pause = verificationPause(account);
  if (!pause) return;
  if (!isUsable(account) || !isAuthenticated(account)) fail("Account unavailable");
  const probe = accountCommand(paths, account, requireAgy(), [
    "-p", "Reply with only the result of 237+412. Do not use tools.", "--model", model, "--print-timeout", "45s",
  ]);
  const result = spawnSync(probe.command, probe.args, {
    env: { ...process.env, ...probe.env }, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
  });
  if (result.status !== 0 || result.stdout.trim() !== "649") {
    process.stdout.write("Probe did not confirm access. Account remains paused.\n");
    return;
  }
  const commit = spawnSync("flock", [import.meta.dirname, process.execPath, import.meta.filename, "resume-if-unchanged", name, pause], { stdio: "inherit" });
  if (commit.status !== 0) fail("Could not resume account");
}

const TOGGLE_USAGE = "agy-pool: usage `agy-pool disable <name> [reason...]` or `agy-pool enable <name>`.";

/** `disable <name> [reason...]` and `enable <name>`: take an account out of automatic picking, or put it back. */
function toggle(disabled: boolean, args: readonly string[], expectedPause?: string): void {
  const [raw, ...words] = args;
  const name = parseAccountName(raw ?? "") ?? fail(TOGGLE_USAGE);
  if (!disabled && words.length > 0) fail(TOGGLE_USAGE);
  const account =
    listAccounts(paths).find((candidate) => candidate.name === name) ??
    fail(`agy-pool: no account named "${name}". \`agy-pool list\` shows the pool.`);
  if (expectedPause !== undefined && verificationPause(account) !== expectedPause) return;
  const reason = words.join(" ").trim() || null;
  setDisabled(account, disabled, reason);
  const after = readAccount(account.name, account.dir);
  process.stdout.write(
    `${JSON.stringify({ account: after.name, disabled: after.disabled, ...(after.disabledReason === null ? {} : { disabledReason: after.disabledReason }) })}\n`,
  );
}

const [command, arg, ...more] = process.argv.slice(2);
switch (command) {
  case "resolve":
    await resolve(arg, more);
    break;
  case "prepare-login":
    prepareLogin([arg ?? "", ...more]);
    break;
  case "list":
    await list(arg === undefined ? [] : [arg, ...more]);
    break;
  case "sync":
    syncAll();
    break;
  case "stats":
    stats(arg === undefined ? [] : [arg, ...more]);
    break;
  case "recheck":
    recheck(arg, more[0]);
    break;
  case "resume-if-unchanged":
    if (arg && more[0]) toggle(false, [arg], more[0]);
    break;
  case "disable":
  case "enable":
    toggle(command === "disable", arg === undefined ? [] : [arg, ...more]);
    break;
  default:
    fail(`agy-pool: unknown command ${command ?? "(none)"}.`);
}
