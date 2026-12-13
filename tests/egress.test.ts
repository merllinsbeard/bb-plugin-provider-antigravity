import { describe, expect, it } from "vitest";
import { NO_PROXY, parseProxyUrl, routeEnv } from "../src/pool/egress.ts";

describe("parseProxyUrl", () => {
  it.each([
    ["socks5://127.0.0.1:18089", "127.0.0.1:18089"],
    ["socks5://127.0.0.1:18089/", "127.0.0.1:18089"],
    ["socks5://user:pw@proxy.example", "proxy.example:1080"],
    ["http://user:pw@127.0.0.1:3128", "127.0.0.1:3128"],
    ["https://proxy.example/", "proxy.example:443"],
  ])("accepts %s with or without a trailing slash", (raw, endpoint) => {
    expect(parseProxyUrl(raw)).toEqual({ kind: "proxy", url: raw, endpoint });
  });

  it.each(["socks5://127.0.0.1:18089/x", "http://127.0.0.1:3128/path", "http://127.0.0.1:3128/?a=1"])("refuses %s, which carries a path or query", (raw) => {
    expect(parseProxyUrl(raw)).toEqual({ kind: "invalid", problem: "must not carry a path or query" });
  });
});

describe("routeEnv", () => {
  it("exempts local, tailnet and api.telegram.org via NO_PROXY without exempting Google hosts", () => {
    const env = routeEnv({ kind: "proxy", url: "http://user:pw@127.0.0.1:3128", endpoint: "127.0.0.1:3128" });
    const entries = env.NO_PROXY.split(",");
    expect(env.NO_PROXY).toBe(NO_PROXY);
    expect(entries).toContain("api.telegram.org");
    expect(entries.some((entry) => entry.includes("google"))).toBe(false);
  });

  it("returns empty env for direct route", () => {
    expect(routeEnv({ kind: "direct" })).toEqual({});
  });
});
