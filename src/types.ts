export type AuthMode = "token" | "key";
export type DnsRecordType = "A" | "AAAA";
export type CreateMode = "v4" | "v6" | "dual";
export type CompareMode = "local" | "cloudflare";
/**
 * 访问 Cloudflare API 的方式：
 * system 跟随 Komari 宿主（含 HTTP_PROXY 等环境变量），direct 插件内直连，custom 走指定代理。
 */
export type ProxyMode = "system" | "direct" | "custom";
export type StatusState =
  | "pending"
  | "running"
  | "success"
  | "error"
  | "skipped"
  | "disabled";

export const INTERVAL_VALUES = [1, 5, 10, 15, 30, 60] as const;
export const TTL_VALUES = [
  1,
  60,
  120,
  300,
  600,
  900,
  1800,
  3600,
  7200,
  18000,
  43200,
  86400,
] as const;
export const MAX_RECORDS = 1000;
export const MAX_DOMAINS_PER_BATCH = 100;
export const MAX_NODES_PER_BATCH = 50;
export const MAX_LOGS = 1000;
export const RECONCILE_MAX_HOURS = 720;
export const RECONCILE_DEFAULT_HOURS = 1;
export const RECORD_MARKER_PREFIX = "komari-ddns-plus:";

export interface Settings {
  version: 1;
  authMode: AuthMode;
  token: string;
  email: string;
  apiKey: string;
  notify: boolean;
  paused: boolean;
  compareMode: CompareMode;
  intervalMinutes: number;
  reconcileHours: number;
  proxyMode: ProxyMode;
  proxyUrl: string;
  updatedAt: string;
}

export interface PublicSettings {
  authMode: AuthMode;
  email: string;
  hasToken: boolean;
  hasApiKey: boolean;
  notify: boolean;
  paused: boolean;
  compareMode: CompareMode;
  intervalMinutes: number;
  reconcileHours: number;
  proxyMode: ProxyMode;
  /** 已脱敏，密码显示为 ***。 */
  proxyUrl: string;
  /** 给界面展示的一句话描述，例如 "socks5 100.64.0.11:11080"。 */
  proxySummary: string;
  updatedAt: string;
}

export interface DdnsRecord {
  id: string;
  groupId: string;
  domain: string;
  type: DnsRecordType;
  nodeUuid: string;
  ttl: number;
  proxied: boolean;
  enabled: boolean;
  intervalMinutes: number;
  adoptExisting: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RuleGroup {
  id: string;
  nodeUuid: string;
  domains: string[];
  mode: CreateMode;
  ttl: number;
  proxied: boolean;
  enabled: boolean;
  intervalMinutes: number;
  adoptExisting: boolean;
  recordIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RecordStatus {
  state: StatusState;
  action?: "created" | "updated" | "unchanged" | "skipped" | "error";
  currentIp?: string;
  recordId?: string;
  lastCheckedAt?: string;
  lastSuccessAt?: string;
  lastChangedAt?: string;
  lastError?: string;
  nextRunAt?: string;
  syncedTtl?: number;
  syncedProxied?: boolean;
  lastReconciledAt?: string;
}

export interface SyncJob {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  total: number;
  completed: number;
  changed: number;
  skipped: number;
  errors: number;
  message?: string;
}

export interface LogEntry {
  id: string;
  at: string;
  level: "info" | "success" | "warning" | "error";
  action: string;
  message: string;
  domain?: string;
  type?: DnsRecordType;
  nodeUuid?: string;
}

export interface NodeInfo {
  uuid: string;
  name: string;
  ipv4: string;
  ipv6: string;
  online: boolean;
  group: string;
}

export interface BatchInput {
  nodeUuids: string[];
  domains: string[];
  mode: CreateMode;
  ttl: number;
  proxied: boolean;
  intervalMinutes: number;
  enabled: boolean;
  adoptExisting: boolean;
}

export interface NotificationChange {
  record: DdnsRecord;
  nodeName: string;
  previousIp?: string;
  currentIp: string;
  action: "created" | "updated";
}

export interface NotificationFailure {
  record: DdnsRecord;
  nodeName: string;
  message: string;
}

export interface NotificationPayload {
  message: string;
  clients: string[];
}

export interface AuthCredentials {
  authMode: AuthMode;
  token: string;
  email: string;
  apiKey: string;
}

export interface CloudflareRecord {
  id: string;
  type: DnsRecordType;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  comment?: string;
}

export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
}
