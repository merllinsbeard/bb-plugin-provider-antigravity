import { describe, expect, it } from "vitest";
import { parseProxyUrl } from "../src/pool/egress.ts";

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
