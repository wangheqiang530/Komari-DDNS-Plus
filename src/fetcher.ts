import { createProxyFetcher, FetchLike } from "./proxy";
import { Settings } from "./types";
import { resolveProxy } from "./util";

/** 单次 Cloudflare 请求的超时时间；插件本身的 permissions.timeout 是 120 秒。 */
const REQUEST_TIMEOUT_MS = 30000;

/**
 * 根据插件设置返回访问 Cloudflare 的请求函数。
 * system 模式直接复用宿主 fetch（会走 Komari 进程的 HTTP_PROXY 等环境变量），
 * direct / custom 模式则用插件内置的 net + tls 客户端，绕开宿主代理。
 */
export function createFetcher(settings: Settings): typeof fetch {
  if (settings.proxyMode === "system") return fetch;
  const proxy = resolveProxy(settings);
  const fetcher: FetchLike = createProxyFetcher({ proxy, timeoutMs: REQUEST_TIMEOUT_MS });
  return fetcher as unknown as typeof fetch;
}
