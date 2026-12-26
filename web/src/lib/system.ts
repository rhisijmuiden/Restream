// Types, fetch helpers and validation for system packages, the security scan and the firewall
// (docs/API_CONTRACT_SYSTEM.md, v1.10.0).
import { useQuery } from '@tanstack/react-query';
import { api } from './api';

// ── System packages ────────────────────────────────────────────────────────────

export type OpsAction = 'os-check' | 'os-upgrade' | 'reboot' | 'auto-updates' | 'security-scan' | 'firewall-apply' | 'firewall-confirm' | 'firewall-disable' | 'upgrade-all';
export interface OpsStatus {
  id?: string; action?: OpsAction; state: 'idle' | 'queued' | 'running' | 'success' | 'failed';
  step?: string; startedAt?: string; finishedAt?: string; message?: string;
}
export interface OsPackage { name: string; current: string; candidate: string; security: boolean; origin: string }
export type ComponentId = 'restream' | 'node' | 'mediamtx' | 'ffmpeg' | 'postgres' | 'nginx';
export interface OsComponent { id: ComponentId | string; version: string | null; latest: string | null }
export interface AutoUpdates { enabled: boolean; securityOnly: boolean; rebootTime: string | null }
export interface OsInfo {
  opsEnabled: boolean;
  os: { name: string; kernel: string; virtualization: string | null; arch: string } | null;
  checkedAt: string | null;
  packages: OsPackage[];
  securityCount: number;
  rebootRequired: boolean;
  rebootPackages: string[];
  autoUpdates: AutoUpdates;
  components: OsComponent[];
  status: OpsStatus;
  log: string;
}

export const osKey = ['system-os'] as const;

export const opsActive = (s: OpsStatus | undefined) => s?.state === 'queued' || s?.state === 'running';

/** The OS state; polled every 2 s while a helper action is queued or runs, or while `watch` is set. */
export function useOs(watch = false) {
  return useQuery({
    queryKey: osKey,
    queryFn: () => api<OsInfo>('/api/system/os'),
    refetchInterval: (q) => (watch || opsActive(q.state.data?.status) ? 2000 : false),
  });
}

/** Every helper request answers with its id; status.json carries the same id. */
export interface OpsRequest { ok: true; id: string }
export const checkOs = () => api<OpsRequest>('/api/system/os/check', { method: 'POST' });
export const upgradeOs = (securityOnly: boolean) => api<OpsRequest>('/api/system/os/upgrade', { method: 'POST', body: { securityOnly } });
export const upgradeAll = (channel: 'production' | 'test') => api<OpsRequest>('/api/system/upgrade-all', { method: 'POST', body: { channel } });
export const rebootOs = () => api<OpsRequest>('/api/system/os/reboot', { method: 'POST', body: { confirm: 'reboot' } });
export const saveAutoUpdates = (a: AutoUpdates) => api<OpsRequest>('/api/system/os/auto-updates', { method: 'PUT', body: a });

// ── Security scan ──────────────────────────────────────────────────────────────

export type Severity = 'low' | 'medium' | 'high' | 'unknown';
export interface CveItem { cve: string; package: string; fixed: boolean; severity: Severity; remote: boolean }
export interface SecurityReport {
  scannedAt: string | null;
  os: { total: number; fixable: number; items: CveItem[] };
  app: { node: string; dependencies: string; advisories: unknown[] };
  status: OpsStatus;
}
export const securityKey = ['system-security'] as const;
export const scanSecurity = () => api<OpsRequest>('/api/system/security/scan', { method: 'POST' });
export const cveUrl = (cve: string) => `https://security-tracker.debian.org/tracker/${encodeURIComponent(cve)}`;

// ── Firewall ───────────────────────────────────────────────────────────────────

export type IngestMode = 'any' | 'trusted';
export type RuleAction = 'allow' | 'deny';
export type RuleProtocol = 'tcp' | 'udp' | 'both';
export interface TrustedServer { id: string; name: string; cidr: string; note: string }
export interface BlockedAddress { id: string; cidr: string; note: string }
export interface CustomRule { id: string; name: string; action: RuleAction; protocol: RuleProtocol; ports: string; sources: string[]; enabled: boolean }
export interface FirewallConfig {
  enabled: boolean;
  ssh: { sources: string[]; bruteForceProtection: boolean };
  web: { sources: string[] };
  ingest: { rtmp: IngestMode; srt: IngestMode };
  webrtc: { open: boolean };
  icmp: boolean;
  trusted: TrustedServer[];
  blocked: BlockedAddress[];
  rules: CustomRule[];
}
export interface FirewallPorts { ssh: number[]; http: number; https: number; rtmp: number; srt: number; webrtc: number }
export interface FirewallResponse { config: FirewallConfig; ports: FirewallPorts; clientIp: string }
export interface FirewallStatus {
  opsEnabled: boolean;
  /** null = the helper has never run, so it is not known yet. */
  supported: boolean | null;
  active: boolean;
  /** loadedAt null = the helper has not loaded the rules yet (confirmBefore is then an estimate). */
  pending: { confirmBefore: string; loadedAt: string | null } | null;
  appliedAt: string | null;
  appliedHash: string | null;
  configHash: string | null;
  otherFirewall: 'ufw' | 'firewalld' | null;
  counters: { dropped: number | null } | null;
  message: string;
}

export const firewallKey = ['firewall'] as const;
export const firewallStatusKey = ['firewall-status'] as const;
export const saveFirewall = (config: FirewallConfig) => {
  const { enabled: _enabled, ...body } = config;
  return api<{ config: FirewallConfig }>('/api/firewall', { method: 'PUT', body });
};
export const applyFirewall = (enabled: boolean, force = false) =>
  api<{ ok: true; id: string; confirmBefore: string | null }>('/api/firewall/apply', { method: 'POST', body: { enabled, force } });
export const confirmFirewall = () => api<OpsRequest>('/api/firewall/confirm', { method: 'POST' });
export const firewallStatus = () => api<FirewallStatus>('/api/firewall/status');

// ── Validation (same rules as the contract) ────────────────────────────────────

export const LIMITS = { entries: 256, name: 64, note: 200 } as const;

function ipv4(s: string) {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === '0' || !p.startsWith('0')));
}

function ipv6(s: string) {
  if (!/^[0-9a-fA-F:.]+$/.test(s)) return false;
  const halves = s.split('::');
  if (halves.length > 2) return false;
  const groups = (h: string) => (h === '' ? [] : h.split(':'));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const all = [...head, ...tail];
  let count = all.length;
  // An embedded IPv4 address (::ffff:192.0.2.1) counts as two groups and must come last.
  const last = all[all.length - 1];
  if (last && last.includes('.')) {
    if (!ipv4(last)) return false;
    all.pop();
    count += 1;
  }
  if (!all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return false;
  return halves.length === 2 ? count < 8 : count === 8;
}

/** An IPv4 or IPv6 address, optionally with a prefix length. */
export function isCidr(value: string) {
  const v = value.trim();
  const [addr, prefix, extra] = v.split('/');
  if (!addr || extra !== undefined) return false;
  const v4 = ipv4(addr);
  if (!v4 && !ipv6(addr)) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (v4 ? 32 : 128);
}

/** One port 1-65535 or a range "a-b" with a ≤ b. */
export function isPorts(value: string) {
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(value.trim());
  if (!m) return false;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return a >= 1 && b <= 65535 && a <= b;
}

export function reservedPorts(p: FirewallPorts) {
  return [...p.ssh, p.http, p.https, p.rtmp, p.srt, p.webrtc];
}

/** Whether a port or range "a-b" covers port `n`. */
export function coversPort(ports: string, n: number) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(ports.trim());
  if (!m) return false;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return n >= a && n <= b;
}

export function hitsReserved(ports: string, p: FirewallPorts) {
  return reservedPorts(p).some((r) => coversPort(ports, r));
}

/** Whether `ip` falls inside one of `sources` (IPv4 only; IPv6 is compared as text). */
export function ipInSources(ip: string, sources: string[]) {
  const toNum = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0);
  return sources.some((s) => {
    const [addr, pre] = s.split('/');
    if (!addr) return false;
    if (!ipv4(ip) || !ipv4(addr)) return addr.toLowerCase() === ip.toLowerCase();
    const bits = pre === undefined ? 32 : Number(pre);
    if (bits === 0) return true;
    const mask = 2 ** 32 - 2 ** (32 - bits);
    return (toNum(ip) & mask) >>> 0 === (toNum(addr) & mask) >>> 0;
  });
}

/** Client-side check of the whole config; returns issues keyed by path, like the server's `issues`. */
export function validateFirewall(c: FirewallConfig, p: FirewallPorts) {
  const issues: Record<string, string> = {};
  const list = (path: string, items: string[]) => {
    if (items.length > LIMITS.entries) issues[path] = 'too_many';
    items.forEach((s, i) => { if (!isCidr(s)) issues[`${path}.${i}`] = 'cidr'; });
  };
  list('ssh.sources', c.ssh.sources);
  list('web.sources', c.web.sources);
  // Mirrors the server (400 trusted_empty): trusted-only with nobody trusted would refuse every encoder on save.
  for (const proto of ['rtmp', 'srt'] as const) if (c.ingest[proto] === 'trusted' && c.trusted.length === 0) issues[`ingest.${proto}`] = 'trusted_empty';
  if (c.trusted.length > LIMITS.entries) issues.trusted = 'too_many';
  c.trusted.forEach((t, i) => {
    if (!t.name.trim()) issues[`trusted.${i}.name`] = 'required';
    if (t.name.length > LIMITS.name) issues[`trusted.${i}.name`] = 'name_long';
    if (!isCidr(t.cidr)) issues[`trusted.${i}.cidr`] = 'cidr';
    if (t.note.length > LIMITS.note) issues[`trusted.${i}.note`] = 'note_long';
  });
  if (c.blocked.length > LIMITS.entries) issues.blocked = 'too_many';
  c.blocked.forEach((b, i) => {
    if (!isCidr(b.cidr)) issues[`blocked.${i}.cidr`] = 'cidr';
    if (b.note.length > LIMITS.note) issues[`blocked.${i}.note`] = 'note_long';
  });
  if (c.rules.length > LIMITS.entries) issues.rules = 'too_many';
  c.rules.forEach((r, i) => {
    if (!r.name.trim()) issues[`rules.${i}.name`] = 'required';
    if (r.name.length > LIMITS.name) issues[`rules.${i}.name`] = 'name_long';
    if (!isPorts(r.ports)) issues[`rules.${i}.ports`] = 'ports';
    else if (r.action === 'deny' && hitsReserved(r.ports, p)) issues[`rules.${i}.ports`] = 'port_reserved';
    list(`rules.${i}.sources`, r.sources);
  });
  return issues;
}

export const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
