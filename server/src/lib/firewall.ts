import { createHash, randomUUID } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { config } from '../config.js';
import { getSetting, type FirewallSettings } from './settings.js';
import { readOpsJson } from './ops.js';

/**
 * Normalises an IPv4/IPv6 address or CIDR prefix the same way the root helper does
 * (deploy/ops/lib/validate.mjs parseCidr): a bare address gets /32 or /128. Returns null when invalid.
 */
export function normalizeCidr(input: string): { cidr: string; family: 4 | 6 } | null {
  if (typeof input !== 'string' || input.length > 64) return null;
  const s = input.trim();
  const slash = s.indexOf('/');
  const addr = slash === -1 ? s : s.slice(0, slash);
  const family = isIP(addr);
  if (!family || addr.includes('%')) return null;
  const max = family === 4 ? 32 : 128;
  let len = max;
  if (slash !== -1) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    len = Number(p);
    if (len > max) return null;
  }
  return { cidr: `${addr.toLowerCase()}/${len}`, family: family as 4 | 6 };
}

export function parsePorts(v: string): [number, number] | null {
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(v);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  return a < 1 || b > 65535 || a > b ? null : [a, b];
}

const cidr = z.string().max(64).transform((v, ctx) => {
  const n = normalizeCidr(v);
  if (!n) { ctx.addIssue({ code: 'custom', message: 'not an IP address or CIDR prefix' }); return z.NEVER; }
  return n.cidr;
});
const cidrList = z.array(cidr).max(256);
const id = z.uuid().optional();
const name = z.string().trim().min(1).max(64);
const note = z.string().max(200).default('');

/** Body of PUT /api/firewall: the full config; `enabled` may be sent but is ignored (apply turns it on or off). */
export const firewallInput = z.strictObject({
  enabled: z.boolean().optional(),
  ssh: z.strictObject({ sources: cidrList, bruteForceProtection: z.boolean() }),
  web: z.strictObject({ sources: cidrList }),
  ingest: z.strictObject({ rtmp: z.enum(['any', 'trusted']), srt: z.enum(['any', 'trusted']) }),
  webrtc: z.strictObject({ open: z.boolean() }),
  icmp: z.boolean(),
  trusted: z.array(z.strictObject({ id, name, cidr, note })).max(256),
  blocked: z.array(z.strictObject({ id, cidr, note })).max(256),
  rules: z.array(z.strictObject({
    id, name,
    action: z.enum(['allow', 'deny']),
    protocol: z.enum(['tcp', 'udp', 'both']),
    ports: z.string().max(11).refine((v) => parsePorts(v) !== null, 'a port or a range a-b (1-65535)'),
    sources: cidrList,
    enabled: z.boolean().default(true),
  })).max(256),
});

/** Gives entries without an id a new one (the helper requires ids). */
export function withIds(c: z.infer<typeof firewallInput>, enabled: boolean): FirewallSettings {
  return {
    enabled,
    ssh: c.ssh, web: c.web, ingest: c.ingest, webrtc: c.webrtc, icmp: c.icmp,
    trusted: c.trusted.map((t) => ({ ...t, id: t.id ?? randomUUID() })),
    blocked: c.blocked.map((t) => ({ ...t, id: t.id ?? randomUUID() })),
    rules: c.rules.map((r) => ({ ...r, id: r.id ?? randomUUID() })),
  };
}

export interface FirewallPorts { ssh: number[]; http: number; https: number; rtmp: number; srt: number; webrtc: number }

/** Ports of this machine. SSH ports come from the helper (it reads `sshd -T` as root); 22 until it ran. */
export function firewallPorts(): FirewallPorts {
  const fw = readOpsJson<{ ports?: { ssh?: unknown } }>('firewall.json');
  const ssh = Array.isArray(fw?.ports?.ssh) ? (fw.ports.ssh as unknown[]).filter((p): p is number => Number.isInteger(p)) : [];
  return {
    ssh: ssh.length ? ssh : [22], http: 80, https: 443,
    rtmp: config.media.rtmpPort, srt: config.media.srtPort, webrtc: config.media.webrtcPort,
  };
}

/** The system port a deny rule would cover, or null. */
export function reservedPortConflict(rule: FirewallSettings['rules'][number], ports: FirewallPorts): number | null {
  const range = parsePorts(rule.ports);
  if (!range || rule.action !== 'deny') return null;
  const used: ['tcp' | 'udp', number][] = [
    ...ports.ssh.map((p) => ['tcp', p] as ['tcp', number]), ['tcp', ports.http], ['tcp', ports.https],
    ['tcp', ports.rtmp], ['udp', ports.srt], ['udp', ports.webrtc], ['tcp', ports.webrtc],
  ];
  for (const [proto, port] of used) {
    if ((rule.protocol === 'both' || rule.protocol === proto) && port >= range[0] && port <= range[1]) return port;
  }
  return null;
}

/** JSON with sorted keys; must match canonicalJson in deploy/ops/lib/firewall.mjs. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** sha256 of the config without `enabled`; equal to the helper's appliedHash for the same config. */
export function firewallHash(c: FirewallSettings): string {
  const { enabled: _enabled, ...rest } = c;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

function unmap(ip: string) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? m[1] : ip;
}

export function buildBlockList(cidrs: string[]): BlockList {
  const list = new BlockList();
  for (const c of cidrs) {
    const n = normalizeCidr(c);
    if (!n) continue;
    const [addr, len] = n.cidr.split('/');
    list.addSubnet(addr, Number(len), n.family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

/** True when `ip` falls inside one of `cidrs`. */
export function ipInList(ip: string, cidrs: string[] | BlockList): boolean {
  const a = unmap(ip.trim());
  const family = isIP(a);
  if (!family) return false;
  const list = cidrs instanceof BlockList ? cidrs : buildBlockList(cidrs);
  return list.check(a, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Trusted ingest sources for the MediaMTX auth hook, which runs before every publish: kept in memory with a prebuilt
 * BlockList, rebuilt after a config change (invalidateFirewallCache) or after 30 s (a restore or another process may
 * have changed the row). Concurrent publishes while it refreshes share one query.
 */
interface IngestRules { at: number; rtmp: boolean; srt: boolean; list: BlockList }
const CACHE_MS = 30_000;
let cache: IngestRules | null = null;
let loading: Promise<IngestRules> | null = null;
let generation = 0;
export function invalidateFirewallCache() { cache = null; loading = null; generation++; }

function ingestRules(sql: Sql): IngestRules | Promise<IngestRules> {
  if (cache && Date.now() - cache.at <= CACHE_MS) return cache;
  if (loading) return loading;
  const gen = generation;
  const p = getSetting(sql, 'firewall').then((fw) => {
    const rules: IngestRules = {
      at: Date.now(), rtmp: fw.ingest.rtmp === 'trusted', srt: fw.ingest.srt === 'trusted',
      list: buildBlockList(fw.trusted.map((t) => t.cidr)),
    };
    // A save that happened while this query ran wins: keep its invalidation.
    if (gen === generation) cache = rules;
    return rules;
  }).finally(() => { if (loading === p) loading = null; });
  loading = p;
  return p;
}

export async function ingestAllowed(sql: Sql, protocol: string, ip: string): Promise<boolean> {
  const restrictedProto = protocol === 'rtmp' || protocol === 'srt';
  if (!restrictedProto) return true;
  const r = await ingestRules(sql);
  const restricted = protocol === 'rtmp' ? r.rtmp : r.srt;
  return !restricted || ipInList(ip, r.list);
}
