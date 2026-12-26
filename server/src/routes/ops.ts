import type { FastifyInstance } from 'fastify';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { appDir, config, readBuildInfo } from '../config.js';
import { HttpError, requireAuth } from '../lib/guards.js';
import { audit } from '../lib/audit.js';
import { getSettings, setSettings, type FirewallSettings } from '../lib/settings.js';
import { opsBusy, readOpsJson, readOpsLog, readOpsStatus, requestOps, type OpsAction } from '../lib/ops.js';
import { readUpdateStatus } from '../lib/updates.js';
import {
  firewallHash, firewallInput, firewallPorts, invalidateFirewallCache, ipInList, reservedPortConflict, withIds,
} from '../lib/firewall.js';

interface FirewallRuntime {
  supported: boolean | null;
  active: boolean;
  pending: { confirmBefore: string; loadedAt: string | null } | null;
  appliedAt: string | null;
  appliedHash: string | null;
  otherFirewall: 'ufw' | 'firewalld' | null;
  counters: { dropped: number | null };
  message: string;
}

/** MediaMTX version this Restream build installs (deploy/lib/media.sh), the "latest" in Components. */
let pinnedMediamtx: string | null | undefined;
function mediamtxPinned() {
  if (pinnedMediamtx === undefined) {
    try {
      pinnedMediamtx = /^MEDIAMTX_VERSION="([^"]+)"/m.exec(readFileSync(path.join(appDir, 'deploy', 'lib', 'media.sh'), 'utf8'))?.[1] ?? null;
    } catch { pinnedMediamtx = null; }
  }
  return pinnedMediamtx;
}

/** A firewall-apply that the helper has not finished yet (queued or running), or null. */
function applyInFlight() {
  const s = readOpsStatus();
  return (s.state === 'queued' || s.state === 'running') && s.action === 'firewall-apply' ? s : null;
}

function firewallRuntime(): FirewallRuntime {
  const fw = readOpsJson<Partial<FirewallRuntime>>('firewall.json') ?? {};
  // While the helper is still loading the rules, the deadline is an estimate and loadedAt is null.
  const inFlight = applyInFlight();
  const startedMs = inFlight?.startedAt ? Date.parse(inFlight.startedAt) : NaN;
  const pending = inFlight
    ? { confirmBefore: new Date((Number.isNaN(startedMs) ? Date.now() : startedMs) + 60_000).toISOString(), loadedAt: null }
    : fw.pending?.confirmBefore ? { confirmBefore: fw.pending.confirmBefore, loadedAt: fw.pending.loadedAt ?? null } : null;
  return {
    supported: typeof fw.supported === 'boolean' ? fw.supported : null,
    active: fw.active === true,
    pending,
    appliedAt: fw.appliedAt ?? null,
    appliedHash: fw.appliedHash ?? null,
    otherFirewall: fw.otherFirewall === 'ufw' || fw.otherFirewall === 'firewalld' ? fw.otherFirewall : null,
    counters: { dropped: typeof fw.counters?.dropped === 'number' ? fw.counters.dropped : null },
    message: typeof fw.message === 'string' ? fw.message : '',
  };
}

/** True while a firewall change waits for its confirmation (or is still being applied). */
function firewallPending() {
  if (applyInFlight()) return true;
  const p = firewallRuntime().pending;
  return !!p && Date.parse(p.confirmBefore) > Date.now();
}

/** Refuses when the helper is off or busy. Other actions also wait for a pending firewall confirmation. */
function ensureOpsFree(action: OpsAction) {
  if (!config.opsEnabled) throw new HttpError(409, 'ops_unavailable');
  if (opsBusy()) throw new HttpError(409, 'ops_busy');
  if (action !== 'firewall-confirm' && action !== 'firewall-disable' && action !== 'firewall-apply' && firewallPending()) {
    throw new HttpError(409, 'ops_busy');
  }
}

export async function opsRoutes(app: FastifyInstance, { sql }: { sql: Sql }) {
  const admin = { preHandler: requireAuth('admin') };

  // --- System packages ---------------------------------------------------------------------------------
  app.get('/api/system/os', admin, async () => {
    const data = readOpsJson<Record<string, unknown>>('os.json');
    const comps = Array.isArray(data?.components) ? data.components as { id: string; version: string | null }[] : [];
    const version = (cid: string) => comps.find((c) => c.id === cid)?.version ?? null;
    return {
      opsEnabled: config.opsEnabled,
      os: data?.os ?? { name: `${os.type()} ${os.release()}`, kernel: os.release(), virtualization: null, arch: os.arch() },
      checkedAt: data?.checkedAt ?? null,
      packages: Array.isArray(data?.packages) ? data.packages : [],
      securityCount: typeof data?.securityCount === 'number' ? data.securityCount : 0,
      rebootRequired: data?.rebootRequired === true,
      rebootPackages: Array.isArray(data?.rebootPackages) ? data.rebootPackages : [],
      autoUpdates: data?.autoUpdates ?? { enabled: false, securityOnly: true, rebootTime: null },
      components: [
        { id: 'restream', version: readBuildInfo().version, latest: null },
        { id: 'node', version: version('node') ?? process.versions.node, latest: null },
        { id: 'mediamtx', version: version('mediamtx'), latest: mediamtxPinned() },
        { id: 'ffmpeg', version: version('ffmpeg'), latest: null },
        { id: 'postgres', version: version('postgres'), latest: null },
        { id: 'nginx', version: version('nginx'), latest: null },
      ],
      status: readOpsStatus(),
      log: readOpsLog(),
    };
  });

  app.post('/api/system/os/check', admin, async (req) => {
    ensureOpsFree('os-check');
    const id = requestOps('os-check', {}, req.user!.email);
    await audit(sql, req, 'system.os_check', { id });
    return { ok: true, id };
  });

  app.post('/api/system/os/upgrade', admin, async (req) => {
    const { securityOnly } = z.strictObject({ securityOnly: z.boolean().default(false) }).parse(req.body ?? {});
    ensureOpsFree('os-upgrade');
    const id = requestOps('os-upgrade', { securityOnly }, req.user!.email);
    await audit(sql, req, 'system.os_upgrade', { id, securityOnly });
    return { ok: true, id };
  });

  app.post('/api/system/os/reboot', admin, async (req) => {
    const body = (req.body ?? {}) as { confirm?: unknown };
    if (body.confirm !== 'reboot') throw new HttpError(400, 'confirm_required');
    ensureOpsFree('reboot');
    const id = requestOps('reboot', {}, req.user!.email);
    await audit(sql, req, 'system.reboot', { id });
    return { ok: true, id };
  });

  app.put('/api/system/os/auto-updates', admin, async (req) => {
    const params = z.strictObject({
      enabled: z.boolean(),
      securityOnly: z.boolean(),
      rebootTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
    }).parse(req.body);
    ensureOpsFree('auto-updates');
    const id = requestOps('auto-updates', params, req.user!.email);
    await audit(sql, req, 'system.auto_updates', { id, ...params });
    return { ok: true, id };
  });

  /** "Update everything": the helper upgrades the system packages, then hands the app update to the updater. */
  app.post('/api/system/upgrade-all', admin, async (req) => {
    const { channel } = z.strictObject({ channel: z.enum(['production', 'test']) }).parse(req.body);
    if (!config.updaterEnabled) throw new HttpError(409, 'updater_unavailable');
    const up = readUpdateStatus();
    if (up.state === 'running' || up.state === 'queued') throw new HttpError(409, 'update_in_progress');
    ensureOpsFree('upgrade-all');
    const id = requestOps('upgrade-all', { channel }, req.user!.email);
    await audit(sql, req, 'system.upgrade_all', { id, channel, from: readBuildInfo().commit });
    return { ok: true, id };
  });

  // --- Security scan ----------------------------------------------------------------------------------
  app.post('/api/system/security/scan', admin, async (req) => {
    ensureOpsFree('security-scan');
    const id = requestOps('security-scan', {}, req.user!.email);
    await audit(sql, req, 'system.security_scan', { id });
    return { ok: true, id };
  });

  app.get('/api/system/security', admin, async () => {
    const data = readOpsJson<{ scannedAt?: string; os?: unknown }>('cves.json');
    return {
      scannedAt: data?.scannedAt ?? null,
      os: data?.os ?? { total: 0, fixable: 0, items: [] },
      app: { node: process.versions.node, dependencies: 'audited_at_build', advisories: [] },
      status: readOpsStatus(),
    };
  });

  // --- Firewall -----------------------------------------------------------------------------------------
  app.get('/api/firewall', admin, async (req) => {
    const { firewall } = await getSettings(sql);
    return { config: firewall, ports: firewallPorts(), clientIp: req.ip };
  });

  app.put('/api/firewall', admin, async (req, reply) => {
    const parsed = firewallInput.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return reply.status(400).send({ error: 'invalid_config', issues });
    }
    const current = (await getSettings(sql)).firewall;
    const next = withIds(parsed.data, current.enabled);
    // Trusted-only ingest is checked by the auth hook as soon as it is saved (also with the firewall off): with an
    // empty list that would refuse every encoder at once.
    if ((next.ingest.rtmp === 'trusted' || next.ingest.srt === 'trusted') && next.trusted.length === 0) {
      throw new HttpError(400, 'trusted_empty');
    }
    const ports = firewallPorts();
    for (const r of next.rules) {
      const port = reservedPortConflict(r, ports);
      if (port !== null) throw new HttpError(400, 'port_reserved', undefined, String(port));
    }
    await setSettings(sql, { firewall: next });
    invalidateFirewallCache();
    await audit(sql, req, 'firewall.saved', { hash: firewallHash(next) });
    return { config: next };
  });

  app.post('/api/firewall/apply', admin, async (req) => {
    const { enabled, force } = z.strictObject({ enabled: z.boolean(), force: z.boolean().default(false) }).parse(req.body);
    ensureOpsFree('firewall-apply');
    const settings = await getSettings(sql);
    const fw: FirewallSettings = { ...settings.firewall, enabled };
    if (enabled && firewallRuntime().supported === false) throw new HttpError(409, 'firewall_unsupported');
    if (enabled && !force && fw.web.sources.length && !ipInList(req.ip, fw.web.sources)) {
      throw new HttpError(409, 'would_lock_out');
    }
    await setSettings(sql, { firewall: fw });
    invalidateFirewallCache();
    if (!enabled) {
      const id = requestOps('firewall-disable', {}, req.user!.email);
      await audit(sql, req, 'firewall.disable', { id });
      return { ok: true, id, confirmBefore: null };
    }
    const id = requestOps('firewall-apply', { config: fw }, req.user!.email);
    await audit(sql, req, 'firewall.apply', { id, hash: firewallHash(fw), force });
    // The helper sets the exact deadline when it has loaded the rules (status: pending.loadedAt/confirmBefore).
    return { ok: true, id, confirmBefore: new Date(Date.now() + 60_000).toISOString() };
  });

  app.post('/api/firewall/confirm', admin, async (req) => {
    if (!config.opsEnabled) throw new HttpError(409, 'ops_unavailable');
    // Called before the helper has loaded the rules: the console tries again.
    if (applyInFlight()) throw new HttpError(409, 'not_loaded_yet');
    const p = firewallRuntime().pending;
    if (!p || Date.parse(p.confirmBefore) <= Date.now()) throw new HttpError(409, 'nothing_to_confirm');
    if (opsBusy()) throw new HttpError(409, 'ops_busy');
    const id = requestOps('firewall-confirm', {}, req.user!.email);
    await audit(sql, req, 'firewall.confirm', { id });
    return { ok: true, id };
  });

  app.get('/api/firewall/status', admin, async () => {
    const { firewall } = await getSettings(sql);
    return { opsEnabled: config.opsEnabled, ...firewallRuntime(), configHash: firewallHash(firewall) };
  });
}
