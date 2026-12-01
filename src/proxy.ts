import * as net from "node:net";
import * as tls from "node:tls";

/** 代理配置本身有问题（地址写错、协议不支持等），由调用方转成 PluginError。 */
export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyConfigError";
  }
}

/**
 * 与 fetch 兼容的请求函数。Cloudflare 客户端通过它注入自定义传输层，
 * 这样代理设置就不依赖 Komari 宿主进程的 HTTP_PROXY 环境变量。
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ProxyKind = "http" | "https" | "socks5";

export interface ProxyEndpoint {
  kind: ProxyKind;
  host: string;
  port: number;
  username: string;
  password: string;
}

const PROTOCOLS: Record<string, ProxyKind> = {
  "http:": "http",
  "https:": "https",
  "socks5:": "socks5",
  "socks5h:": "socks5",
};

const DEFAULT_PORTS: Record<ProxyKind, number> = {
  http: 8080,
  https: 443,
  socks5: 1080,
};

const SOCKS5_ERRORS: Record<number, string> = {
  1: "代理服务器内部错误",
  2: "代理规则不允许该连接",
  3: "目标网络不可达",
  4: "目标主机不可达",
  5: "目标拒绝连接",
  6: "TTL 过期",
  7: "代理不支持该命令",
  8: "代理不支持该地址类型",
};

/** 解析代理地址；留空返回 null（直连）。 */
export function parseProxyUrl(raw: unknown): ProxyEndpoint | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ProxyConfigError("代理地址格式不正确，例如 socks5h://100.64.0.11:11080。");
  }
  const kind = PROTOCOLS[url.protocol.toLowerCase()];
  if (!kind) {
    throw new ProxyConfigError("代理仅支持 http://、https://、socks5:// 与 socks5h:// 协议。");
  }
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (!host) throw new ProxyConfigError("代理地址缺少主机名。");
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[kind];
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProxyConfigError("代理端口无效。");
  }
  let username = "";
  let password = "";
  try {
    username = decodeURIComponent(url.username || "");
    password = decodeURIComponent(url.password || "");
  } catch {
    throw new ProxyConfigError("代理地址中的用户名或密码无法解析。");
  }
  return { kind, host, port, username, password };
}

/** 把代理地址中的密码替换成 ***，用于回显给前端。 */
export function maskProxyUrl(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return "";
  try {
    const url = new URL(text);
    if (!url.password) return text;
    url.password = "***";
    return url.toString();
  } catch {
    return text;
  }
}

/** 前端把脱敏后的密码原样提交回来时，沿用已保存的真实密码。 */
export function restoreMaskedProxyUrl(next: string, previous: string): string {
  if (!next) return "";
  if (!next.includes(":***@")) return next;
  const saved = typeof previous === "string" ? previous.trim() : "";
  if (!saved) return next;
  try {
    const masked = new URL(maskProxyUrl(saved));
    const candidate = new URL(next);
    if (masked.host !== candidate.host) return next;
    candidate.password = new URL(saved).password;
    return candidate.toString();
  } catch {
    return next;
  }
}

/** 给前端展示用的代理描述，例如 "socks5 100.64.0.11:11080"。 */
export function describeProxy(endpoint: ProxyEndpoint | null): string {
  if (!endpoint) return "直连";
  const auth = endpoint.username ? "（带认证）" : "";
  return `${endpoint.kind} ${endpoint.host}:${endpoint.port}${auth}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") {
    const out = new Uint8Array(chunk.length);
    for (let index = 0; index < chunk.length; index++) out[index] = chunk.charCodeAt(index) & 0xff;
    return out;
  }
  if (chunk && typeof chunk === "object" && typeof (chunk as { length?: unknown }).length === "number") {
    const source = chunk as { length: number; [index: number]: number };
    const out = new Uint8Array(source.length);
    for (let index = 0; index < source.length; index++) out[index] = source[index] & 0xff;
    return out;
  }
  return new Uint8Array(0);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

function bytes(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) out[index] = values[index] & 0xff;
  return out;
}

/**
 * 自己实现 UTF-8 解码，不依赖 Buffer/TextDecoder。
 * Komari 的 MoeJS 运行时里这些全局对象的行为不完全确定，而代理层拿到的全是小体积 JSON。
 */
function decodeUtf8(input: Uint8Array): string {
  let text = "";
  let index = 0;
  while (index < input.length) {
    const first = input[index];
    if (first < 0x80) {
      text += String.fromCharCode(first);
      index += 1;
    } else if (first < 0xe0) {
      text += String.fromCharCode(((first & 0x1f) << 6) | (input[index + 1] & 0x3f));
      index += 2;
    } else if (first < 0xf0) {
      text += String.fromCharCode(
        ((first & 0x0f) << 12) | ((input[index + 1] & 0x3f) << 6) | (input[index + 2] & 0x3f),
      );
      index += 3;
    } else {
      const codePoint =
        ((first & 0x07) << 18) |
        ((input[index + 1] & 0x3f) << 12) |
        ((input[index + 2] & 0x3f) << 6) |
        (input[index + 3] & 0x3f);
      const adjusted = codePoint - 0x10000;
      text += String.fromCharCode(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
      index += 4;
    }
  }
  return text;
}

function decodeLatin1(input: Uint8Array): string {
  let text = "";
  for (let index = 0; index < input.length; index++) text += String.fromCharCode(input[index]);
  return text;
}

function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let index = 0; index < text.length; index++) {
    let code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  const result = new Uint8Array(out.length);
  for (let index = 0; index < out.length; index++) result[index] = out[index];
  return result;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64Encode(input: Uint8Array): string {
  let text = "";
  let index = 0;
  while (index + 2 < input.length) {
    const chunk = (input[index] << 16) | (input[index + 1] << 8) | input[index + 2];
    text += BASE64_ALPHABET[(chunk >> 18) & 63];
    text += BASE64_ALPHABET[(chunk >> 12) & 63];
    text += BASE64_ALPHABET[(chunk >> 6) & 63];
    text += BASE64_ALPHABET[chunk & 63];
    index += 3;
  }
  const rest = input.length - index;
  if (rest === 1) {
    const chunk = input[index] << 16;
    text += BASE64_ALPHABET[(chunk >> 18) & 63];
    text += BASE64_ALPHABET[(chunk >> 12) & 63];
    text += "==";
  } else if (rest === 2) {
    const chunk = (input[index] << 16) | (input[index + 1] << 8);
    text += BASE64_ALPHABET[(chunk >> 18) & 63];
    text += BASE64_ALPHABET[(chunk >> 12) & 63];
    text += BASE64_ALPHABET[(chunk >> 6) & 63];
    text += "=";
  }
  return text;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  if (!needle.length) return from;
  const limit = haystack.length - needle.length;
  for (let start = from; start <= limit; start++) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return -1;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "未知错误");
}

/** 把 net/tls 套接字包装成带缓冲的顺序读取器。 */
class SocketReader {
  private buffer: Uint8Array = new Uint8Array(0);
  private ended = false;
  private failure: Error | null = null;
  private readonly listeners: Array<[string, (...args: any[]) => void]> = [];

  constructor(private readonly socket: any) {
    this.attach("data", (chunk: unknown) => {
      const bytes = toBytes(chunk);
      if (!bytes.length) return;
      this.buffer = concatBytes([this.buffer, bytes]);
    });
    this.attach("end", () => {
      this.ended = true;
    });
    this.attach("close", () => {
      this.ended = true;
    });
    this.attach("error", (error: unknown) => {
      this.failure = new Error(errorText(error));
    });
  }

  private attach(event: string, handler: (...args: any[]) => void): void {
    this.listeners.push([event, handler]);
    this.socket.on(event, handler);
  }

  /** 解除监听，交给后续的 TLS 升级使用。 */
  detach(): Uint8Array {
    for (const [event, handler] of this.listeners) {
      const remove = this.socket.removeListener || this.socket.off;
      if (typeof remove === "function") remove.call(this.socket, event, handler);
    }
    this.listeners.length = 0;
    const rest = this.buffer;
    this.buffer = new Uint8Array(0);
    return rest;
  }

  private async pump(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
    const started = Date.now();
    while (!check()) {
      if (this.failure) throw this.failure;
      if (this.ended) throw new Error(`${label}：连接在收到完整响应前关闭`);
      if (Date.now() - started > timeoutMs) {
        const received = this.buffer.length;
        const preview = received
          ? decodeLatin1(this.buffer.subarray(0, Math.min(160, received))).replace(/[^\x20-\x7e]+/g, ".")
          : "";
        throw new Error(
          `${label}：等待响应超时（已收到 ${received} 字节${preview ? `，开头：${preview}` : ""}）`,
        );
      }
      await sleep(10);
    }
  }

  async readUntil(needle: string, timeoutMs: number, label: string): Promise<Uint8Array> {
    const marker = encodeUtf8(needle);
    await this.pump(() => indexOfBytes(this.buffer, marker) >= 0, timeoutMs, label);
    const index = indexOfBytes(this.buffer, marker);
    const result = copyBytes(this.buffer.subarray(0, index));
    this.buffer = copyBytes(this.buffer.subarray(index + marker.length));
    return result;
  }

  async readExact(count: number, timeoutMs: number, label: string): Promise<Uint8Array> {
    await this.pump(() => this.buffer.length >= count, timeoutMs, label);
    const result = copyBytes(this.buffer.subarray(0, count));
    this.buffer = copyBytes(this.buffer.subarray(count));
    return result;
  }

  async readToEnd(timeoutMs: number, label: string): Promise<Uint8Array> {
    await this.pump(() => this.ended, timeoutMs, label);
    const result = this.buffer;
    this.buffer = new Uint8Array(0);
    return result;
  }
}

/**
 * 建立 TCP 连接。data 监听必须在这里就挂上：
 * Komari 的 net 模块在 emit("connect") 之后立刻开始读取，若等到 await 返回后再挂监听，
 * 首批响应字节会落到空事件上被丢掉（并发时尤其明显）。
 */
async function connectTcp(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ socket: any; reader: SocketReader }> {
  const socket = await new Promise<any>((resolve, reject) => {
    let settled = false;
    let handle: any;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          handle?.destroy();
        } catch {
          // 忽略关闭失败
        }
        reject(error);
        return;
      }
      resolve(handle);
    };
    const timer = setTimeout(() => {
      finish(new Error(`连接 ${host}:${port} 超时`));
    }, timeoutMs);
    try {
      handle = net.connect({ host, port });
    } catch (error) {
      finish(new Error(`连接 ${host}:${port} 失败：${errorText(error)}`));
      return;
    }
    handle.once("connect", () => finish());
    handle.once("error", (error: unknown) => finish(new Error(errorText(error))));
  });
  const reader = new SocketReader(socket);
  return { socket, reader };
}

/**
 * 把已建立的 TCP 连接升级成 TLS。
 * 同样要在 tls.connect 返回后立刻挂 data 监听：secureConnect 之后的握手数据
 * 会在下一个事件循环任务里到达，晚挂就会丢。
 */
async function upgradeTls(
  socket: any,
  servername: string,
  timeoutMs: number,
): Promise<{ socket: any; reader: SocketReader }> {
  let secure: any = null;
  let reader: SocketReader | null = null;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
        return;
      }
      resolve();
    };
    const timer = setTimeout(() => {
      finish(new Error(`与 ${servername} 建立 TLS 连接超时`));
    }, timeoutMs);
    try {
      secure = tls.connect({ socket, servername }, () => finish());
    } catch (error) {
      finish(new Error(`TLS 握手失败：${errorText(error)}`));
      return;
    }
    reader = new SocketReader(secure);
    secure.once("error", (error: unknown) => finish(new Error(`TLS 握手失败：${errorText(error)}`)));
  });
  return { socket: secure, reader: reader as unknown as SocketReader };
}

async function socks5Handshake(
  socket: any,
  reader: SocketReader,
  endpoint: ProxyEndpoint,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<void> {
  const needAuth = Boolean(endpoint.username || endpoint.password);
  socket.write(needAuth ? bytes(5, 2, 0, 2) : bytes(5, 1, 0));
  const greeting = await reader.readExact(2, timeoutMs, "SOCKS5 握手");
  if (greeting[0] !== 5) throw new Error("代理返回了非 SOCKS5 响应");
  if (greeting[1] === 0xff) throw new Error("代理拒绝所有 SOCKS5 认证方式");
  if (greeting[1] === 2) {
    const user = encodeUtf8(endpoint.username);
    const pass = encodeUtf8(endpoint.password);
    if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 用户名或密码过长");
    const auth = new Uint8Array(3 + user.length + pass.length);
    auth[0] = 1;
    auth[1] = user.length;
    auth.set(user, 2);
    auth[2 + user.length] = pass.length;
    auth.set(pass, 3 + user.length);
    socket.write(auth);
    const reply = await reader.readExact(2, timeoutMs, "SOCKS5 认证");
    if (reply[1] !== 0) throw new Error("SOCKS5 代理认证失败");
  } else if (greeting[1] !== 0) {
    throw new Error(`代理要求不支持的 SOCKS5 认证方式（${greeting[1]}）`);
  }

  const hostBytes = encodeUtf8(host);
  if (hostBytes.length > 255) throw new Error("目标域名过长，无法通过 SOCKS5 代理访问");
  const request = new Uint8Array(7 + hostBytes.length);
  request[0] = 5;
  request[1] = 1;
  request[2] = 0;
  request[3] = 3;
  request[4] = hostBytes.length;
  request.set(hostBytes, 5);
  request[5 + hostBytes.length] = (port >> 8) & 0xff;
  request[6 + hostBytes.length] = port & 0xff;
  socket.write(request);

  const head = await reader.readExact(4, timeoutMs, "SOCKS5 连接");
  if (head[0] !== 5) throw new Error("代理返回了无效的 SOCKS5 响应");
  if (head[1] !== 0) throw new Error(SOCKS5_ERRORS[head[1]] || `SOCKS5 连接失败（代码 ${head[1]}）`);
  if (head[3] === 1) {
    await reader.readExact(6, timeoutMs, "SOCKS5 响应");
  } else if (head[3] === 4) {
    await reader.readExact(18, timeoutMs, "SOCKS5 响应");
  } else if (head[3] === 3) {
    const length = await reader.readExact(1, timeoutMs, "SOCKS5 响应");
    await reader.readExact(length[0] + 2, timeoutMs, "SOCKS5 响应");
  } else {
    throw new Error("代理返回了不支持的 SOCKS5 地址类型");
  }
}

async function httpConnect(
  socket: any,
  reader: SocketReader,
  endpoint: ProxyEndpoint,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<void> {
  const target = `${host}:${port}`;
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, "Proxy-Connection: keep-alive"];
  if (endpoint.username || endpoint.password) {
    const token = base64Encode(encodeUtf8(`${endpoint.username}:${endpoint.password}`));
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(encodeUtf8(lines.join("\r\n") + "\r\n\r\n"));
  const head = await reader.readUntil("\r\n\r\n", timeoutMs, "HTTP 代理 CONNECT");
  const statusLine = decodeLatin1(head).split("\r\n")[0] || "";
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
  if (!match) throw new Error("HTTP 代理返回了无法解析的响应");
  const status = Number(match[1]);
  if (status !== 200) throw new Error(`HTTP 代理拒绝建立隧道（HTTP ${status}）`);
}

async function connectThroughProxy(
  endpoint: ProxyEndpoint,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ socket: any; reader: SocketReader }> {
  let opened = await connectTcp(endpoint.host, endpoint.port, timeoutMs);
  if (endpoint.kind === "https") {
    opened.reader.detach();
    opened = await upgradeTls(opened.socket, endpoint.host, timeoutMs);
  }
  if (endpoint.kind === "socks5") {
    await socks5Handshake(opened.socket, opened.reader, endpoint, host, port, timeoutMs);
  } else {
    await httpConnect(opened.socket, opened.reader, endpoint, host, port, timeoutMs);
  }
  const leftover = opened.reader.detach();
  if (leftover.length) {
    // 隧道建立后不应有残留数据；真有的话说明代理实现异常，直接报错比悄悄丢弃更安全。
    throw new Error("代理在隧道建立后返回了多余数据");
  }
  return opened;
}

function normalizeHeaders(input: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!input) return headers;
  if (typeof (input as Headers).forEach === "function" && typeof (input as any).get === "function") {
    (input as Headers).forEach((value, key) => {
      headers[key.toLowerCase()] = String(value);
    });
    return headers;
  }
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (Array.isArray(entry) && entry.length >= 2) {
        headers[String(entry[0]).toLowerCase()] = String(entry[1]);
      }
    }
    return headers;
  }
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    headers[key.toLowerCase()] = String(value);
  }
  return headers;
}

async function readChunked(reader: SocketReader, timeoutMs: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (;;) {
    const line = decodeLatin1(await reader.readUntil("\r\n", timeoutMs, "读取 chunk 长度"));
    const size = parseInt(line.split(";")[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) throw new Error("响应使用了无法解析的 chunked 编码");
    if (size === 0) {
      for (;;) {
        const trailer = decodeLatin1(await reader.readUntil("\r\n", timeoutMs, "读取响应尾部"));
        if (!trailer) break;
      }
      break;
    }
    parts.push(await reader.readExact(size, timeoutMs, "读取 chunk 数据"));
    await reader.readExact(2, timeoutMs, "读取 chunk 结束符");
  }
  return concatBytes(parts);
}

export interface ProxyFetcherOptions {
  /** null 表示直连，不经过任何代理。 */
  proxy: ProxyEndpoint | null;
  /** 单次请求的整体超时，默认 30 秒。 */
  timeoutMs?: number;
}

/**
 * 创建一个不依赖宿主 HTTP_PROXY 的请求函数。
 * 直连、HTTP/HTTPS CONNECT 隧道与 SOCKS5（含用户名密码）都在这里实现。
 */
export function createProxyFetcher(options: ProxyFetcherOptions): FetchLike {
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 30000);
  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const secure = url.protocol === "https:";
    const host = url.hostname;
    const port = url.port ? Number(url.port) : secure ? 443 : 80;
    const method = String(init.method || "GET").toUpperCase();
    const path = `${url.pathname || "/"}${url.search || ""}`;
    const bodyText = typeof init.body === "string" ? init.body : "";
    const requestHeaders = normalizeHeaders(init.headers);
    const target = options.proxy ? describeProxy(options.proxy) : "直连";

    let opened: { socket: any; reader: SocketReader };
    try {
      opened = options.proxy
        ? await connectThroughProxy(options.proxy, host, port, timeoutMs)
        : await connectTcp(host, port, timeoutMs);
      if (secure) {
        opened.reader.detach();
        opened = await upgradeTls(opened.socket, host, timeoutMs);
      }
    } catch (error) {
      throw new Error(`通过 ${target} 访问 ${host} 失败：${errorText(error)}`);
    }

    const socket = opened.socket;
    const reader = opened.reader;
    try {
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${url.host}`,
        "Accept-Encoding: identity",
        "Connection: close",
      ];
      const lower = new Set(Object.keys(requestHeaders));
      for (const [key, value] of Object.entries(requestHeaders)) {
        if (key === "host" || key === "connection" || key === "accept-encoding") continue;
        lines.push(`${key.replace(/(^|-)([a-z])/g, (_m, p, c) => p + c.toUpperCase())}: ${value}`);
      }
      if (bodyText && !lower.has("content-length")) {
        lines.push(`Content-Length: ${encodeUtf8(bodyText).length}`);
      }
      const payload = encodeUtf8(lines.join("\r\n") + "\r\n\r\n" + bodyText);
      socket.write(payload);

      const headText = decodeLatin1(await reader.readUntil("\r\n\r\n", timeoutMs, "读取响应头"));
      const headLines = headText.split("\r\n");
      const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(headLines[0] || "");
      if (!statusMatch) throw new Error("服务端返回了无法解析的 HTTP 响应");
      const status = Number(statusMatch[1]);
      const statusText = statusMatch[2] || "";
      const responseHeaders: Record<string, string> = {};
      for (const line of headLines.slice(1)) {
        if (!line) continue;
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        responseHeaders[key] = responseHeaders[key] ? `${responseHeaders[key]}, ${value}` : value;
      }
      if (status >= 300 && status < 400) {
        throw new Error(`服务端返回重定向（HTTP ${status}），已拒绝跟随`);
      }

      const transferEncoding = String(responseHeaders["transfer-encoding"] || "").toLowerCase();
      const contentLength = Number(responseHeaders["content-length"]);
      let bodyBytes: Uint8Array;
      if (transferEncoding.includes("chunked")) {
        bodyBytes = await readChunked(reader, timeoutMs);
      } else if (Number.isFinite(contentLength) && contentLength >= 0) {
        bodyBytes = await reader.readExact(contentLength, timeoutMs, "读取响应体");
      } else {
        bodyBytes = await reader.readToEnd(timeoutMs, "读取响应体");
      }
      try {
        socket.destroy();
      } catch {
        // 连接已关闭时忽略
      }
      return new Response(decodeUtf8(bodyBytes), {
        status,
        statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      try {
        socket.destroy();
      } catch {
        // 忽略
      }
      throw new Error(`通过 ${target} 请求 ${url.host} 失败：${errorText(error)}`);
    }
  };
}
