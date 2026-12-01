import { describe, expect, it } from "vitest";
import {
  describeProxy,
  maskProxyUrl,
  parseProxyUrl,
  ProxyConfigError,
  restoreMaskedProxyUrl,
} from "../src/proxy";
import { normalizeSettings, publicSettings } from "../src/util";

const BASE = {
  authMode: "token" as const,
  token: "t".repeat(40),
  intervalMinutes: 1,
};

describe("proxy url parsing", () => {
  it("treats an empty value as direct connection", () => {
    expect(parseProxyUrl("")).toBeNull();
    expect(parseProxyUrl("   ")).toBeNull();
    expect(parseProxyUrl(undefined)).toBeNull();
  });

  it("parses socks5 and socks5h as socks5 endpoints", () => {
    expect(parseProxyUrl("socks5h://100.64.0.11:11080")).toEqual({
      kind: "socks5",
      host: "100.64.0.11",
      port: 11080,
      username: "",
      password: "",
    });
    expect(parseProxyUrl("socks5://100.64.0.11:1080")?.kind).toBe("socks5");
  });

  it("parses http and https proxies with credentials", () => {
    expect(parseProxyUrl("http://proxy.example.com:8080")).toMatchObject({
      kind: "http",
      host: "proxy.example.com",
      port: 8080,
    });
    const withAuth = parseProxyUrl("http://user:p%40ss@proxy.example.com:8080");
    expect(withAuth?.username).toBe("user");
    expect(withAuth?.password).toBe("p@ss");
    expect(parseProxyUrl("https://proxy.example.com")?.port).toBe(443);
  });

  it("falls back to the protocol default port", () => {
    expect(parseProxyUrl("socks5://127.0.0.1")?.port).toBe(1080);
    expect(parseProxyUrl("http://127.0.0.1")?.port).toBe(8080);
  });

  it("rejects unsupported protocols and malformed urls", () => {
    expect(() => parseProxyUrl("ftp://127.0.0.1:21")).toThrow(ProxyConfigError);
    expect(() => parseProxyUrl("127.0.0.1:1080")).toThrow(ProxyConfigError);
    expect(() => parseProxyUrl("socks5://127.0.0.1:99999")).toThrow(ProxyConfigError);
  });

  it("describes an endpoint for the admin ui", () => {
    expect(describeProxy(null)).toBe("直连");
    expect(describeProxy(parseProxyUrl("socks5h://100.64.0.11:11080"))).toBe(
      "socks5 100.64.0.11:11080",
    );
    expect(describeProxy(parseProxyUrl("http://user:pass@10.0.0.2:3128"))).toBe(
      "http 10.0.0.2:3128（带认证）",
    );
  });
});

describe("proxy url masking", () => {
  it("keeps urls without a password untouched", () => {
    expect(maskProxyUrl("socks5h://100.64.0.11:11080")).toBe("socks5h://100.64.0.11:11080");
    expect(maskProxyUrl("")).toBe("");
  });

  it("hides the password when echoing back to the browser", () => {
    const masked = maskProxyUrl("http://user:secret@proxy.example.com:8080");
    expect(masked).toContain("***");
    expect(masked).not.toContain("secret");
  });

  it("restores the saved password when the masked value comes back", () => {
    const saved = "http://user:secret@proxy.example.com:8080";
    const masked = maskProxyUrl(saved);
    expect(restoreMaskedProxyUrl(masked, saved)).toContain("secret");
    expect(restoreMaskedProxyUrl(masked, saved)).not.toContain("***");
  });

  it("accepts a brand new url without touching the saved one", () => {
    const saved = "http://user:secret@proxy.example.com:8080";
    const next = "socks5h://100.64.0.11:11080";
    expect(restoreMaskedProxyUrl(next, saved)).toBe(next);
  });

  it("keeps the masked placeholder when nothing was saved yet", () => {
    const next = "http://user:***@proxy.example.com:8080";
    expect(restoreMaskedProxyUrl(next, "")).toBe(next);
  });
});

describe("proxy settings", () => {
  it("defaults to the system proxy so existing installs keep working", () => {
    const settings = normalizeSettings({ ...BASE });
    expect(settings.proxyMode).toBe("system");
    expect(settings.proxyUrl).toBe("");
    expect(publicSettings(settings).proxySummary).toBe("跟随 Komari 环境");
  });

  it("requires a valid url in custom mode", () => {
    expect(() => normalizeSettings({ ...BASE, proxyMode: "custom" })).toThrow(/代理/);
    expect(() =>
      normalizeSettings({ ...BASE, proxyMode: "custom", proxyUrl: "not-a-url" }),
    ).toThrow(/代理/);
  });

  it("stores a custom proxy url", () => {
    const settings = normalizeSettings({
      ...BASE,
      proxyMode: "custom",
      proxyUrl: "socks5h://100.64.0.11:11080",
    });
    expect(settings.proxyMode).toBe("custom");
    expect(settings.proxyUrl).toBe("socks5h://100.64.0.11:11080");
    expect(publicSettings(settings).proxySummary).toBe("socks5 100.64.0.11:11080");
  });

  it("keeps the saved password when the masked url is submitted again", () => {
    const saved = normalizeSettings({
      ...BASE,
      proxyMode: "custom",
      proxyUrl: "http://user:secret@proxy.example.com:8080",
    });
    const next = normalizeSettings(
      { ...BASE, proxyMode: "custom", proxyUrl: publicSettings(saved).proxyUrl },
      saved,
    );
    expect(next.proxyUrl).toContain("secret");
  });

  it("clears the url when switching away from custom mode", () => {
    const saved = normalizeSettings({
      ...BASE,
      proxyMode: "custom",
      proxyUrl: "socks5h://100.64.0.11:11080",
    });
    const direct = normalizeSettings({ ...BASE, proxyMode: "direct" }, saved);
    expect(direct.proxyMode).toBe("direct");
    expect(direct.proxyUrl).toBe("");
    expect(publicSettings(direct).proxySummary).toBe("直连");
  });

  it("ignores unknown proxy modes", () => {
    const settings = normalizeSettings({ ...BASE, proxyMode: "weird" });
    expect(settings.proxyMode).toBe("system");
  });
});
