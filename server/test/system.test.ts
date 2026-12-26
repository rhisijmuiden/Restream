import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Client, addUser, loginWithEnrolment, setup } from './helpers.js';
import { config } from '../src/config.js';
import { firewallHash, ingestAllowed, invalidateFirewallCache, ipInList, normalizeCidr } from '../src/lib/firewall.js';
import { decrypt, decryptCached, encrypt } from '../src/lib/crypto.js';
import { getSetting, getSettings, setSettings } from '../src/lib/settings.js';
// The root helper's pure modules (plain .mjs, no dependencies).
import { parseCidr, parseRequest, validateFirewallConfig, MAX_REQUEST_BYTES } from '../../deploy/ops/lib/validate.mjs';
import { configHash, generateRuleset, otherFirewallCommands } from '../../deploy/ops/lib/firewall.mjs';
import {
  parseAptListUpgradable, parseAptSimulate, parseDebsecan, parseOsRelease, parseUnattendedConfig, rebootNeeded, unattendedConfig,
} from '../../deploy/ops/lib/apt.mjs';
import { writeRequestAsUser } from '../../deploy/ops/lib/userfile.mjs';

const requestFile = () => path.join(config.opsRequestDir, 'request.json');
const readRequest = () => JSON.parse(readFileSync(requestFile(), 'utf8'));
const writeStatus = (name: string, v: unknown) => {
  mkdirSync(config.opsStatusDir, { recursive: true });
  writeFileSync(path.join(config.opsStatusDir, name), JSON.stringify(v));
};
const clearOps = () => {
  rmSync(config.opsRequestDir, { recursive: true, force: true });
  rmSync(config.opsStatusDir, { recursive: true, force: true });
};

const ports = { ssh: [22], http: 80, https: 443, rtmp: 1935, srt: 8890, webrtc: 8189 };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const baseConfig = () => ({
  enabled: true,
  ssh: { sources: [] as string[], bruteForceProtection: true },
  web: { sources: [] as string[] },
  ingest: { rtmp: 'any', srt: 'any' },
  webrtc: { open: true },
  icmp: true,
  trusted: [] as { id: string; name: string; cidr: string; note: string }[],
  blocked: [] as { id: string; cidr: string; note: string }[],
  rules: [] as Record<string, unknown>[],
});

describe('system and firewall API', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let admin: Client;
  let op: Client;

  beforeAll(async () => {
    ctx = await setup();
    await addUser(ctx.sql, 'admin@example.com', 'correct horse battery');
    await addUser(ctx.sql, 'op@example.com', 'correct horse battery', 'operator');
    admin = new Client(ctx.app);
    op = new Client(ctx.app);
    await loginWithEnrolment(admin, 'admin@example.com', 'correct horse battery');
    await loginWithEnrolment(op, 'op@example.com', 'correct horse battery');
  });
  afterAll(async () => { clearOps(); await ctx.app.close(); await ctx.sql.end(); });
  beforeEach(() => { clearOps(); config.opsEnabled = true; });

  it('is for administrators only', async () => {
    for (const url of ['/api/system/os', '/api/system/security', '/api/firewall', '/api/firewall/status']) {
      expect((await op.get(url)).statusCode).toBe(403);
    }
    expect((await op.post('/api/system/os/check')).statusCode).toBe(403);
    expect((await op.post('/api/firewall/apply', { enabled: true })).statusCode).toBe(403);
  });

  it('shows the OS state with defaults before the first check', async () => {
    const r = (await admin.get('/api/system/os')).json();
    expect(r.opsEnabled).toBe(true);
    expect(r.checkedAt).toBeNull();
    expect(r.packages).toEqual([]);
    expect(r.status.state).toBe('idle');
    expect(r.components.map((c: { id: string }) => c.id)).toEqual(['restream', 'node', 'mediamtx', 'ffmpeg', 'postgres', 'nginx']);
    expect(r.components.find((c: { id: string }) => c.id === 'mediamtx').latest).toBe('v1.23.0');
  });

  it('serves os.json from the helper', async () => {
    writeStatus('os.json', {
      os: { name: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.48-1-amd64', virtualization: 'lxc', arch: 'amd64' },
      checkedAt: '2026-12-26T10:00:00Z',
      packages: [{ name: 'openssl', current: '3.5.1-1', candidate: '3.5.1-1+deb13u1', security: true, origin: 'Debian-Security' }],
      securityCount: 1, rebootRequired: false, rebootPackages: [],
      autoUpdates: { enabled: true, securityOnly: true, rebootTime: null },
      components: [{ id: 'node', version: '26.15.1' }, { id: 'nginx', version: '1.26.3' }],
    });
    const r = (await admin.get('/api/system/os')).json();
    expect(r.os.virtualization).toBe('lxc');
    expect(r.securityCount).toBe(1);
    expect(r.components.find((c: { id: string }) => c.id === 'nginx').version).toBe('1.26.3');
  });

  it('queues an OS check and refuses a second action while busy', async () => {
    const res = (await admin.post('/api/system/os/check')).json();
    const req = readRequest();
    expect(res).toEqual({ ok: true, id: req.id });
    expect(req.action).toBe('os-check');
    expect(req.requestedBy).toBe('admin@example.com');
    // What the app writes is accepted by the helper's own validation.
    expect(parseRequest(readFileSync(requestFile(), 'utf8')).action).toBe('os-check');
    expect((await admin.post('/api/system/os/upgrade', { securityOnly: true })).json().error).toBe('ops_busy');
    expect((await admin.get('/api/system/os')).json().status.state).toBe('queued');
    rmSync(requestFile());
    writeStatus('status.json', { id: req.id, action: 'os-check', state: 'running', step: 'apt-update' });
    expect((await admin.post('/api/system/security/scan')).json().error).toBe('ops_busy');
  });

  it('refuses everything when the helper is not installed', async () => {
    config.opsEnabled = false;
    expect((await admin.post('/api/system/os/check')).json().error).toBe('ops_unavailable');
    expect((await admin.post('/api/firewall/apply', { enabled: true })).json().error).toBe('ops_unavailable');
  });

  it('upgrades, reboots and sets automatic updates with valid input only', async () => {
    expect((await admin.post('/api/system/os/upgrade', { securityOnly: true })).statusCode).toBe(200);
    expect(readRequest().params).toEqual({ securityOnly: true });
    rmSync(requestFile());
    expect((await admin.post('/api/system/os/upgrade', { securityOnly: true, extra: 1 })).statusCode).toBe(400);

    expect((await admin.post('/api/system/os/reboot', {})).json().error).toBe('confirm_required');
    expect((await admin.post('/api/system/os/reboot', { confirm: 'reboot' })).statusCode).toBe(200);
    expect(readRequest().action).toBe('reboot');
    rmSync(requestFile());

    expect((await admin.req('PUT', '/api/system/os/auto-updates', { enabled: true, securityOnly: true, rebootTime: '25:00' })).statusCode).toBe(400);
    expect((await admin.req('PUT', '/api/system/os/auto-updates', { enabled: true, securityOnly: false, rebootTime: '04:00' })).statusCode).toBe(200);
    expect(parseRequest(readFileSync(requestFile(), 'utf8')).params).toEqual({ enabled: true, securityOnly: false, rebootTime: '04:00' });
  });

  it('serves the security scan', async () => {
    expect((await admin.get('/api/system/security')).json().scannedAt).toBeNull();
    writeStatus('cves.json', { scannedAt: '2026-12-26T10:00:00Z', os: { total: 1, fixable: 1, items: [{ cve: 'CVE-2026-1234', package: 'openssl', fixed: true, severity: 'high', remote: true }] } });
    const r = (await admin.get('/api/system/security')).json();
    expect(r.os.items[0].cve).toBe('CVE-2026-1234');
    expect(r.app).toMatchObject({ node: process.versions.node, dependencies: 'audited_at_build' });
  });

  it('validates and normalises the firewall config', async () => {
    const g = (await admin.req('GET', '/api/firewall', undefined, { 'x-forwarded-for': '198.51.100.7' })).json();
    expect(g.config.enabled).toBe(false);
    expect(g.ports).toEqual({ ssh: [22], http: 80, https: 443, rtmp: 1935, srt: 8890, webrtc: 8189 });
    expect(g.clientIp).toBe('198.51.100.7');

    const bad = { ...baseConfig(), trusted: [{ name: 'Studio', cidr: '300.1.1.1', note: '' }] };
    const r1 = await admin.req('PUT', '/api/firewall', bad);
    expect(r1.statusCode).toBe(400);
    expect(r1.json().error).toBe('invalid_config');
    expect(r1.json().issues[0].path).toBe('trusted.0.cidr');
    expect((await admin.req('PUT', '/api/firewall', { ...baseConfig(), surprise: true })).json().error).toBe('invalid_config');
    expect((await admin.req('PUT', '/api/firewall', { ...baseConfig(), rules: [{ name: 'x', action: 'allow', protocol: 'tcp', ports: '20-10', sources: [], enabled: true }] })).json().error).toBe('invalid_config');

    // Trusted-only ingest with nobody trusted would refuse every encoder the moment it is saved.
    for (const ingest of [{ rtmp: 'trusted', srt: 'any' }, { rtmp: 'any', srt: 'trusted' }]) {
      const r = await admin.req('PUT', '/api/firewall', { ...baseConfig(), ingest });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('trusted_empty');
    }

    const deny443 = { ...baseConfig(), rules: [{ name: 'No web', action: 'deny', protocol: 'tcp', ports: '400-500', sources: [], enabled: true }] };
    const r2 = await admin.req('PUT', '/api/firewall', deny443);
    expect(r2.json()).toMatchObject({ error: 'port_reserved', detail: '443' });

    const good = {
      ...baseConfig(),
      ingest: { rtmp: 'trusted', srt: 'any' },
      trusted: [{ name: 'Studio encoder', cidr: '203.0.113.10', note: '' }, { name: 'Office', cidr: '2001:DB8::/48', note: 'v6' }],
      rules: [{ name: 'Monitoring', action: 'allow', protocol: 'tcp', ports: '9100', sources: ['10.0.0.0/8'], enabled: true }],
    };
    const r3 = await admin.req('PUT', '/api/firewall', good);
    expect(r3.statusCode).toBe(200);
    const saved = r3.json().config;
    expect(saved.enabled).toBe(false);
    expect(saved.trusted[0].cidr).toBe('203.0.113.10/32');
    expect(saved.trusted[1].cidr).toBe('2001:db8::/48');
    expect(saved.trusted[0].id).toMatch(/^[0-9a-f-]{36}$/);
    // The helper accepts the stored config as it is and computes the same hash.
    expect(configHash(validateFirewallConfig(saved))).toBe(firewallHash(saved));
    const st = (await admin.get('/api/firewall/status')).json();
    expect(st).toMatchObject({ opsEnabled: true, supported: null, active: false, pending: null, configHash: firewallHash(saved) });
  });

  it('applies with a lock-out check and confirms', async () => {
    const cfg = { ...baseConfig(), web: { sources: ['192.0.2.0/24'] } };
    expect((await admin.req('PUT', '/api/firewall', cfg)).statusCode).toBe(200);
    const r1 = await admin.req('POST', '/api/firewall/apply', { enabled: true }, { 'x-forwarded-for': '198.51.100.7' });
    expect(r1.json().error).toBe('would_lock_out');
    expect(existsSync(requestFile())).toBe(false);
    const r2 = await admin.req('POST', '/api/firewall/apply', { enabled: true }, { 'x-forwarded-for': '192.0.2.44' });
    expect(r2.statusCode).toBe(200);
    expect(Date.parse(r2.json().confirmBefore)).toBeGreaterThan(Date.now());
    const req = parseRequest(readFileSync(requestFile(), 'utf8'));
    expect(req.action).toBe('firewall-apply');
    expect(req.params).not.toHaveProperty('noRollback');
    expect(req.params.config.web.sources).toEqual(['192.0.2.0/24']);
    rmSync(requestFile());

    // force skips the lock-out check
    expect((await admin.req('POST', '/api/firewall/apply', { enabled: true, force: true }, { 'x-forwarded-for': '198.51.100.7' })).statusCode).toBe(200);
    rmSync(requestFile());

    expect((await admin.post('/api/firewall/confirm')).json().error).toBe('nothing_to_confirm');

    // Applied but not loaded by the helper yet: pending without loadedAt, confirm is too early.
    const applied = (await admin.req('POST', '/api/firewall/apply', { enabled: true, force: true })).json();
    expect(applied.id).toBe(readRequest().id);
    const early = (await admin.get('/api/firewall/status')).json();
    expect(early.pending.loadedAt).toBeNull();
    expect(Date.parse(early.pending.confirmBefore)).toBeGreaterThan(Date.now());
    expect((await admin.post('/api/firewall/confirm')).json().error).toBe('not_loaded_yet');
    rmSync(requestFile());
    writeStatus('status.json', { id: applied.id, action: 'firewall-apply', state: 'running', step: 'load', startedAt: new Date().toISOString() });
    expect((await admin.post('/api/firewall/confirm')).json().error).toBe('not_loaded_yet');
    writeStatus('status.json', { id: applied.id, action: 'firewall-apply', state: 'success', step: 'done' });

    const confirmBefore = new Date(Date.now() + 50_000).toISOString();
    const loadedAt = new Date().toISOString();
    writeStatus('firewall.json', { supported: true, active: true, pending: { confirmBefore, loadedAt }, appliedAt: loadedAt, appliedHash: 'abc', otherFirewall: null, counters: { dropped: 5 }, message: '' });
    // Other actions wait until the firewall change is confirmed (or rolled back).
    expect((await admin.post('/api/system/os/check')).json().error).toBe('ops_busy');
    expect((await admin.get('/api/firewall/status')).json()).toMatchObject({ active: true, pending: { confirmBefore, loadedAt }, counters: { dropped: 5 } });
    expect((await admin.post('/api/firewall/confirm')).json()).toMatchObject({ ok: true });
    expect(readRequest().action).toBe('firewall-confirm');
    rmSync(requestFile());

    expect((await admin.post('/api/firewall/apply', { enabled: false })).json()).toMatchObject({ ok: true, confirmBefore: null });
    expect(readRequest().action).toBe('firewall-disable');
    expect((await admin.get('/api/firewall')).json().config.enabled).toBe(false);
  });

  it('updates everything: system packages first, then the app via the updater', async () => {
    expect((await op.post('/api/system/upgrade-all', { channel: 'production' })).statusCode).toBe(403);
    expect((await admin.post('/api/system/upgrade-all', { channel: 'main' })).statusCode).toBe(400);
    const r = (await admin.post('/api/system/upgrade-all', { channel: 'test' })).json();
    const req = parseRequest(readFileSync(requestFile(), 'utf8'));
    expect(r).toEqual({ ok: true, id: req.id });
    expect(req).toMatchObject({ action: 'upgrade-all', params: { channel: 'test' } });
    expect((await admin.post('/api/system/upgrade-all', { channel: 'test' })).json().error).toBe('ops_busy');
    rmSync(requestFile());
    // An app update that is already queued blocks it too.
    mkdirSync(config.updateRequestDir, { recursive: true });
    writeFileSync(path.join(config.updateRequestDir, 'request.json'), '{"channel":"test"}');
    expect((await admin.post('/api/system/upgrade-all', { channel: 'test' })).json().error).toBe('update_in_progress');
    rmSync(path.join(config.updateRequestDir, 'request.json'));
    const [a] = await ctx.sql<{ details: { channel: string } }[]>`SELECT details FROM audit_log WHERE action = 'system.upgrade_all'`;
    expect(a.details.channel).toBe('test');
  });

  it('refuses to turn on a firewall the machine cannot run', async () => {
    writeStatus('firewall.json', { supported: false, active: false, pending: null, message: 'nftables is not available' });
    expect((await admin.post('/api/firewall/apply', { enabled: true, force: true })).json().error).toBe('firewall_unsupported');
  });

  describe('trusted ingest sources in the MediaMTX auth hook', () => {
    let key = '';
    const hook = (body: object) =>
      ctx.app.inject({ method: 'POST', url: '/api/internal/mediamtx/auth', payload: body, remoteAddress: '127.0.0.1' });

    beforeAll(async () => {
      await admin.post('/api/streams', { name: 'Main' });
      key = (await admin.get('/api/streams')).json().streams[0].ingest.streamKey;
    });

    it('accepts any source by default', async () => {
      await admin.req('PUT', '/api/firewall', baseConfig());
      expect((await hook({ action: 'publish', path: `live/${key}`, protocol: 'rtmp', ip: '198.51.100.1' })).statusCode).toBe(200);
    });

    it('refuses RTMP from untrusted sources and keeps SRT open', async () => {
      const cfg = {
        ...baseConfig(), ingest: { rtmp: 'trusted', srt: 'any' },
        trusted: [{ name: 'Studio', cidr: '203.0.113.0/24', note: '' }, { name: 'v6', cidr: '2001:db8::/32', note: '' }],
      };
      expect((await admin.req('PUT', '/api/firewall', cfg)).statusCode).toBe(200);
      expect((await hook({ action: 'publish', path: `live/${key}`, protocol: 'rtmp', ip: '203.0.113.9' })).statusCode).toBe(200);
      expect((await hook({ action: 'publish', path: `live/${key}`, protocol: 'rtmp', ip: '::ffff:203.0.113.9' })).statusCode).toBe(200);
      expect((await hook({ action: 'publish', path: `live/${key}`, protocol: 'rtmp', ip: '2001:db8::5' })).statusCode).toBe(200);
      expect((await hook({ action: 'publish', path: `live/${key}`, protocol: 'rtmp', ip: '198.51.100.1' })).statusCode).toBe(401);
      expect((await hook({ action: 'publish', path: `live/${key}`, protocol: 'srt', ip: '198.51.100.1' })).statusCode).toBe(200);
    });

    it('keeps the trusted list in memory: one query per refresh, also for a burst of publishes', async () => {
      let queries = 0;
      const sql = ctx.sql as unknown as (...a: unknown[]) => unknown;
      const counted = Object.assign((...a: unknown[]) => { queries++; return sql(...a); }, ctx.sql) as typeof ctx.sql;
      invalidateFirewallCache();
      const burst = await Promise.all(Array.from({ length: 50 }, (_, i) => ingestAllowed(counted, 'rtmp', i % 2 ? '203.0.113.9' : '198.51.100.1')));
      expect(queries).toBe(1);
      expect(burst.filter(Boolean)).toHaveLength(25);
      for (let i = 0; i < 100; i++) await ingestAllowed(counted, 'rtmp', '203.0.113.9');
      expect(queries).toBe(1);
      // Other protocols never need the list.
      invalidateFirewallCache();
      expect(await ingestAllowed(counted, 'rtsp', '198.51.100.1')).toBe(true);
      expect(queries).toBe(1);
    });

    it('does not keep a list that was loaded while the config changed', async () => {
      invalidateFirewallCache();
      const pending = ingestAllowed(ctx.sql, 'rtmp', '198.51.100.1');
      const fw = await getSetting(ctx.sql, 'firewall');
      await setSettings(ctx.sql, { firewall: { ...fw, ingest: { rtmp: 'any', srt: 'any' } } });
      invalidateFirewallCache();
      await pending;
      expect(await ingestAllowed(ctx.sql, 'rtmp', '198.51.100.1')).toBe(true);
      await setSettings(ctx.sql, { firewall: fw });
      invalidateFirewallCache();
      expect(await ingestAllowed(ctx.sql, 'rtmp', '198.51.100.1')).toBe(false);
    });

    it('lets MediaMTX use its own API and metrics from this machine only', async () => {
      expect((await hook({ action: 'api', ip: '127.0.0.1' })).statusCode).toBe(200);
      expect((await hook({ action: 'metrics', ip: '::1' })).statusCode).toBe(200);
      expect((await hook({ action: 'api', ip: '203.0.113.9' })).statusCode).toBe(401);
    });
  });
});

describe('restream-cli firewall-enable/-disable (as restream, printing the helper request)', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => { ctx = await setup(); clearOps(); });
  afterAll(async () => { await ctx.app.close(); await ctx.sql.end(); });

  const cli = (cmd: string) => execFileSync(process.execPath, ['--import', 'tsx', path.join(__dirname, '..', 'src', 'cli.ts'), cmd], {
    env: process.env, encoding: 'utf8',
  });

  it('saves the setting and prints exactly one request the helper accepts', async () => {
    const on = cli('firewall-enable');
    expect(on.trim().split('\n')).toHaveLength(1);
    const req = parseRequest(on.trim());
    expect(req).toMatchObject({ action: 'firewall-apply', requestedBy: 'restream-cli' });
    expect(req.params.config.enabled).toBe(true);
    expect((await getSettings(ctx.sql)).firewall.enabled).toBe(true);
    // Nothing goes through the request directory (that path always has the rollback timer).
    expect(existsSync(requestFile())).toBe(false);

    const off = parseRequest(cli('firewall-disable').trim());
    expect(off).toMatchObject({ action: 'firewall-disable', params: {} });
    expect((await getSettings(ctx.sql)).firewall.enabled).toBe(false);
  });

  it('the helper reads a request from stdin, refuses what it does not know, and only as root', () => {
    const helper = path.join(__dirname, '..', '..', 'deploy', 'ops', 'restream-ops.mjs');
    const bad = JSON.stringify({ id: uuid(9), action: 'firewall-apply', requestedBy: 'restream-cli', requestedAt: '', params: { config: baseConfig(), noRollback: true } });
    let code = 0; let stderr = '';
    try {
      execFileSync(process.execPath, [helper, '--stdin'], { input: bad, env: { ...process.env, OPS_STATUS_DIR: config.opsStatusDir }, stdio: 'pipe' });
    } catch (e) { code = (e as { status: number }).status; stderr = String((e as { stderr: Buffer }).stderr); }
    if (process.getuid?.() === 0) {
      expect(code).toBe(2);
      expect(stderr).toMatch(/request refused: params.noRollback: unknown field/);
      expect(JSON.parse(readFileSync(path.join(config.opsStatusDir, 'status.json'), 'utf8'))).toMatchObject({ state: 'failed', step: 'validate' });
      // Only the firewall actions of restream-cli are accepted on stdin.
      for (const action of ['os-upgrade', 'reboot', 'upgrade-all']) {
        const other = JSON.stringify({ id: uuid(10), action, requestedBy: 'x', requestedAt: '', params: action === 'upgrade-all' ? { channel: 'test' } : {} });
        let c = 0; let err = '';
        try {
          execFileSync(process.execPath, [helper, '--stdin'], { input: other, env: { ...process.env, OPS_STATUS_DIR: config.opsStatusDir }, stdio: 'pipe' });
        } catch (e) { c = (e as { status: number }).status; err = String((e as { stderr: Buffer }).stderr); }
        expect(c).toBe(2);
        expect(err).toMatch(/not accepted on stdin/);
      }
    } else {
      expect(code).toBe(1);
      expect(stderr).toMatch(/must run as root/);
    }
  });
});

describe('decryptCached', () => {
  it('returns what decrypt returns, also for a changed secret and past its size limit', () => {
    const a = encrypt('stream-key-a');
    const b = encrypt('stream-key-a');
    expect(decryptCached(a)).toBe('stream-key-a');
    expect(decryptCached(a)).toBe(decrypt(a));
    expect(decryptCached(b)).toBe('stream-key-a');
    const c = encrypt('rotated');
    expect(decryptCached(c)).toBe('rotated');
    for (let i = 0; i < 5; i++) expect(decryptCached(encrypt(`v${i}`), 2)).toBe(`v${i}`);
    expect(() => decryptCached('AAAA')).toThrow();
  });
});

describe('getSetting', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => { ctx = await setup(); });
  afterAll(async () => { await ctx.app.close(); await ctx.sql.end(); });
  it('matches the group in getSettings, with defaults for missing fields', async () => {
    expect(await getSetting(ctx.sql, 'health')).toEqual({ uploadMbps: 0 });
    await ctx.sql`INSERT INTO settings (key, value) VALUES ('firewall', ${ctx.sql.json({ icmp: false } as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const one = await getSetting(ctx.sql, 'firewall');
    expect(one).toEqual((await getSettings(ctx.sql)).firewall);
    expect(one.icmp).toBe(false);
    expect(one.ingest).toEqual({ rtmp: 'any', srt: 'any' });
  });
});

describe('CIDR handling', () => {
  it('normalises addresses and prefixes the same way in the app and the helper', () => {
    for (const [input, out] of [['203.0.113.10', '203.0.113.10/32'], ['10.0.0.0/8', '10.0.0.0/8'], ['2001:DB8::1', '2001:db8::1/128'], [' 192.0.2.0/24 ', '192.0.2.0/24']]) {
      expect(normalizeCidr(input)?.cidr).toBe(out);
      expect(parseCidr(input)?.cidr).toBe(out);
    }
    for (const bad of ['300.1.1.1', '10.0.0.0/33', '2001:db8::/129', 'fe80::1%eth0', 'example.com', '10.0.0.0/', '']) {
      expect(normalizeCidr(bad)).toBeNull();
      expect(parseCidr(bad)).toBeNull();
    }
  });

  it('matches IPs against lists', () => {
    expect(ipInList('203.0.113.200', ['203.0.113.0/24'])).toBe(true);
    expect(ipInList('203.0.114.1', ['203.0.113.0/24'])).toBe(false);
    expect(ipInList('::ffff:10.1.2.3', ['10.0.0.0/8'])).toBe(true);
    expect(ipInList('2001:db8:1::1', ['2001:db8::/32'])).toBe(true);
    expect(ipInList('not-an-ip', ['0.0.0.0/0'])).toBe(false);
  });
});

describe('helper request validation', () => {
  const req = (o: Record<string, unknown>) => JSON.stringify({ id: uuid(1), action: 'os-check', requestedBy: 'a@b.c', requestedAt: '2026-12-26T10:00:00Z', params: {}, ...o });
  it('accepts known actions with known fields only', () => {
    expect(parseRequest(req({})).action).toBe('os-check');
    expect(() => parseRequest(req({ action: 'rm-rf' }))).toThrow(/unknown action/);
    expect(() => parseRequest(req({ extra: 1 }))).toThrow(/unknown field/);
    expect(() => parseRequest(req({ params: { x: 1 } }))).toThrow(/unknown field/);
    expect(() => parseRequest(req({ id: '../../etc' }))).toThrow(/invalid format/);
    expect(() => parseRequest(req({ requestedBy: 'a"; rm -rf /' }))).toThrow();
    expect(() => parseRequest('{nope')).toThrow(/JSON/);
    expect(() => parseRequest(' '.repeat(MAX_REQUEST_BYTES + 1))).toThrow(/too large/);
    expect(() => parseRequest(req({ action: 'auto-updates', params: { enabled: true, securityOnly: true, rebootTime: '4:00; reboot' } }))).toThrow();
  });

  it('validates firewall configs strictly', () => {
    const cfg = { ...baseConfig(), trusted: [{ id: uuid(2), name: 'x', cidr: '1.2.3.4', note: '' }] };
    const ok = parseRequest(req({ action: 'firewall-apply', params: { config: cfg } }));
    expect(ok.params.config.trusted[0].cidr).toBe('1.2.3.4/32');
    // A request file can never skip the rollback timer, whoever owns it (only root's --stdin can).
    expect(() => parseRequest(req({ action: 'firewall-apply', params: { config: cfg, noRollback: true } }))).toThrow(/unknown field/);
    expect(() => validateFirewallConfig({ ...cfg, trusted: [{ id: uuid(2), name: 'x', cidr: '1.2.3.4; flush ruleset', note: '' }] })).toThrow(/CIDR/);
    expect(() => validateFirewallConfig({ ...cfg, rules: [{ id: uuid(3), name: 'x', action: 'allow', protocol: 'tcp', ports: '22 accept', sources: [], enabled: true }] })).toThrow(/port/);
    expect(() => validateFirewallConfig({ ...cfg, ingest: { rtmp: 'all', srt: 'any' } })).toThrow();
    expect(() => validateFirewallConfig({ ...cfg, blocked: Array.from({ length: 257 }, (_, i) => ({ id: uuid(i), cidr: '10.0.0.1', note: '' })) })).toThrow(/256/);
  });
});

describe('nftables ruleset', () => {
  const config1 = validateFirewallConfig({
    ...baseConfig(),
    ssh: { sources: ['10.0.0.0/8', '2001:db8::/32'], bruteForceProtection: true },
    ingest: { rtmp: 'trusted', srt: 'trusted' },
    webrtc: { open: false },
    trusted: [{ id: uuid(1), name: 'Studio', cidr: '203.0.113.10', note: '' }],
    blocked: [{ id: uuid(2), cidr: '198.51.100.0/24', note: '' }, { id: uuid(3), cidr: '2001:db8:dead::/48', note: '' }],
    rules: [
      { id: uuid(4), name: 'Monitoring', action: 'allow', protocol: 'tcp', ports: '9100-9110', sources: ['10.0.0.0/8'], enabled: true },
      { id: uuid(5), name: 'No SMTP', action: 'deny', protocol: 'both', ports: '25', sources: [], enabled: true },
      { id: uuid(6), name: 'Off', action: 'allow', protocol: 'udp', ports: '5000', sources: [], enabled: false },
    ],
  });
  const script = generateRuleset(config1, { ...ports, ssh: [22, 2222] });

  it('replaces only its own table, drops by default and counts drops', () => {
    expect(script).toContain('table inet restream\ndelete table inet restream\ntable inet restream {');
    expect(script).toContain('type filter hook input priority filter; policy drop;');
    expect(script).not.toMatch(/flush ruleset/);
    expect(script.trimEnd().split('\n').slice(-3)[0]).toBe('    counter name "dropped" drop');
    expect(script).toContain('ct state established,related accept');
    expect(script).toContain('iif "lo" accept');
  });

  it('drops blocked sources before anything else is accepted', () => {
    const lines = script.split('\n');
    const blocked = lines.findIndex((l) => l.includes('@blocked_v4'));
    expect(lines[blocked]).toBe('    ip saddr @blocked_v4 counter drop');
    expect(lines).toContain('    ip6 saddr @blocked_v6 counter drop');
    expect(blocked).toBeLessThan(lines.findIndex((l) => l.includes('established,related')));
    expect(script).toContain('elements = { 198.51.100.0/24 }');
    expect(script).toContain('elements = { 2001:db8:dead::/48 }');
  });

  it('opens SSH only for its sources, with brute-force protection', () => {
    expect(script).toContain('ip saddr @ssh_v4 tcp dport { 22, 2222 } accept');
    expect(script).toContain('ip6 saddr @ssh_v6 tcp dport { 22, 2222 } accept');
    expect(script).toMatch(/tcp dport \{ 22, 2222 \} ct state new update @ssh_flood_v4 \{ ip saddr limit rate over 10\/minute burst 5 packets \} counter drop/);
    expect(script).not.toMatch(/^\s+tcp dport \{ 22, 2222 \} accept/m);
  });

  it('accepts RTMP and SRT only from trusted sources and closes WebRTC', () => {
    expect(script).toContain('ip saddr @trusted_v4 tcp dport 1935 accept');
    expect(script).toContain('ip saddr @trusted_v4 udp dport 8890 accept');
    expect(script).toContain('elements = { 203.0.113.10 }');
    expect(script).not.toMatch(/^\s+tcp dport 1935 accept/m);
    expect(script).not.toContain('th dport 8189');
    expect(script).toContain('tcp dport 80 accept');
    expect(script).toContain('tcp dport 443 accept');
  });

  it('adds custom rules (deny before accepts, disabled rules left out)', () => {
    expect(script).toContain('ip saddr @rule0_v4 tcp dport 9100-9110 accept');
    expect(script).toContain('meta l4proto { tcp, udp } th dport 25 counter drop');
    expect(script).not.toContain('5000');
    const lines = script.split('\n');
    expect(lines.findIndex((l) => l.includes('th dport 25'))).toBeLessThan(lines.findIndex((l) => l.includes('tcp dport 443 accept')));
  });

  it('opens everything for the default config', () => {
    const s = generateRuleset(validateFirewallConfig(baseConfig()), ports);
    expect(s).toContain('    tcp dport 22 accept');
    expect(s).toContain('    tcp dport 1935 accept');
    expect(s).toContain('    udp dport 8890 accept');
    expect(s).toContain('meta l4proto { tcp, udp } th dport 8189 accept');
    expect(s).toContain('icmp type { echo-request');
    expect(generateRuleset(validateFirewallConfig({ ...baseConfig(), icmp: false }), ports)).not.toContain('echo-request');
  });

  // nft may live in /usr/sbin, which is not always on a user's PATH; it may also lack the rights (container).
  const probe = path.join(tmpdir(), `restream-nft-probe-${process.pid}.nft`);
  writeFileSync(probe, 'table inet restream_probe {\n}\n');
  const nft = ['nft', '/usr/sbin/nft', '/sbin/nft'].find((bin) => {
    try { execFileSync(bin, ['-c', '-f', probe], { stdio: 'ignore' }); return true; } catch { return false; }
  });
  rmSync(probe, { force: true });
  it('applies the SSH and console source limits to open connections too (before established is accepted)', () => {
    const s = generateRuleset(validateFirewallConfig({ ...baseConfig(), web: { sources: ['192.0.2.0/24'] } }), ports);
    const lines = s.split('\n');
    const est = lines.indexOf('    ct state established,related accept');
    expect(lines.indexOf('    ip saddr != @web_v4 tcp dport 443 counter drop')).toBeGreaterThan(-1);
    expect(lines.indexOf('    ip saddr != @web_v4 tcp dport 443 counter drop')).toBeLessThan(est);
    // No IPv6 source given: IPv6 to the console is closed too, not open.
    expect(lines.indexOf('    meta nfproto ipv6 tcp dport 443 counter drop')).toBeLessThan(est);
    // One set declaration per list, used by the drop and by the accept.
    expect(s.match(/set web_v4 \{/g)).toHaveLength(1);
    expect(s).toContain('ip saddr @web_v4 tcp dport 443 accept');
    // Port 80 stays open for Let's Encrypt (HTTP-01) and the redirect, even with limited console sources.
    expect(lines.indexOf('    tcp dport 80 accept')).toBeGreaterThan(est);
    expect(s).not.toMatch(/tcp dport 80 counter drop/);
    // config1: SSH limited (v4 and v6 sets), console open to everyone: no pre-filter for 80/443.
    expect(script).toContain('    ip saddr != @ssh_v4 tcp dport { 22, 2222 } counter drop');
    expect(script).toContain('    ip6 saddr != @ssh_v6 tcp dport { 22, 2222 } counter drop');
    expect(script).not.toContain('tcp dport 443 counter drop');
    expect(generateRuleset(validateFirewallConfig(baseConfig()), ports)).not.toContain('saddr !=');
  });

  // A real run in two network namespaces (root with nft and ip): an open console connection from an address that
  // the new rules no longer allow stops getting through, so a confirmation from there fails and the rollback runs.
  const netns = !!nft && process.getuid?.() === 0 && (() => {
    try { execFileSync('ip', ['netns', 'add', `rsprobe${process.pid}`], { stdio: 'ignore' }); execFileSync('ip', ['netns', 'del', `rsprobe${process.pid}`], { stdio: 'ignore' }); return true; } catch { return false; }
  })();
  it.skipIf(!netns)('cuts an open console connection from a source that is no longer allowed (network namespaces)', async () => {
    const { spawn } = await import('node:child_process');
    const srv = `rss${process.pid}`; const cli = `rsc${process.pid}`;
    const ip = (...a: string[]) => execFileSync('ip', a, { stdio: 'pipe' });
    const dir = path.join(tmpdir(), `restream-netns-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const load = (sources: string[]) => {
      const f = path.join(dir, `${sources.join('_').replace(/[/:]/g, '-')}.nft`);
      writeFileSync(f, generateRuleset(validateFirewallConfig({ ...baseConfig(), web: { sources } }), ports));
      ip('netns', 'exec', srv, nft!, '-f', f);
    };
    const procs: import('node:child_process').ChildProcess[] = [];
    try {
      ip('netns', 'add', srv); ip('netns', 'add', cli);
      ip('link', 'add', 'rsv0', 'netns', srv, 'type', 'veth', 'peer', 'name', 'rcv0', 'netns', cli);
      ip('-n', srv, 'addr', 'add', '10.77.0.1/24', 'dev', 'rsv0'); ip('-n', srv, 'link', 'set', 'rsv0', 'up');
      ip('-n', cli, 'addr', 'add', '10.77.0.2/24', 'dev', 'rcv0'); ip('-n', cli, 'link', 'set', 'rcv0', 'up');
      load(['10.77.0.0/24']);
      const lines = (p: import('node:child_process').ChildProcess) => {
        const seen: string[] = [];
        p.stdout!.setEncoding('utf8').on('data', (d: string) => seen.push(...d.split('\n').filter(Boolean)));
        return (want: string, ms: number) => new Promise<boolean>((resolve) => {
          const until = Date.now() + ms;
          const t = setInterval(() => { if (seen.includes(want) || Date.now() > until) { clearInterval(t); resolve(seen.includes(want)); } }, 20);
        });
      };
      const server = spawn('ip', ['netns', 'exec', srv, process.execPath, '-e',
        "require('net').createServer((s) => s.pipe(s)).listen(443, '10.77.0.1', () => console.log('up'))"]);
      procs.push(server);
      expect(await lines(server)('up', 5000)).toBe(true);
      const client = spawn('ip', ['netns', 'exec', cli, process.execPath, '-e',
        "const s = require('net').connect(443, '10.77.0.1', () => console.log('connected')); s.setEncoding('utf8');" +
        "s.on('data', (d) => d.split('\\n').filter(Boolean).forEach((l) => console.log(l))); process.stdin.on('data', (d) => s.write(d));"], { stdio: ['pipe', 'pipe', 'pipe'] });
      procs.push(client);
      const got = lines(client);
      expect(await got('connected', 5000)).toBe(true);
      client.stdin!.write('one\n');
      expect(await got('one', 3000)).toBe(true);
      // The new rules allow the console only from another network: the open connection is cut.
      load(['192.0.2.0/24']);
      client.stdin!.write('two\n');
      expect(await got('two', 1500)).toBe(false);
    } finally {
      for (const p of procs) p.kill('SIGKILL');
      try { ip('netns', 'del', srv); } catch { /* gone */ }
      try { ip('netns', 'del', cli); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops ufw/firewalld only for the waiting time, disables them on confirmation, and starts them again', () => {
    // A stop keeps the unit enabled, so a reboot or crash before the confirmation brings it back.
    expect(otherFirewallCommands('ufw', 'stop')).toEqual([['systemctl', ['stop', 'ufw']]]);
    expect(otherFirewallCommands('firewalld', 'stop')).toEqual([['systemctl', ['stop', 'firewalld']]]);
    expect(otherFirewallCommands('ufw', 'disable')).toEqual([['ufw', ['--force', 'disable']]]);
    expect(otherFirewallCommands('firewalld', 'disable')).toEqual([['systemctl', ['disable', '--now', 'firewalld']]]);
    expect(otherFirewallCommands('ufw', 'start').map(([c]) => c)).toEqual(['systemctl', 'ufw']);
    expect(otherFirewallCommands('firewalld', 'start')).toEqual([['systemctl', ['enable', '--now', 'firewalld']]]);
    expect(otherFirewallCommands('iptables', 'stop')).toEqual([]);
  });

  it.skipIf(!nft)('passes nft -c', () => {
    const dir = path.join(tmpdir(), `restream-nft-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    for (const [i, s] of [script, generateRuleset(validateFirewallConfig(baseConfig()), ports)].entries()) {
      const f = path.join(dir, `r${i}.nft`);
      writeFileSync(f, s);
      execFileSync(nft!, ['-c', '-f', f]);
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('apt and debsecan parsers', () => {
  it('parses apt-get -s full-upgrade', () => {
    const out = `NOTE: This is only a simulation!
Reading package lists...
Building dependency tree...
Calculating upgrade...
The following packages will be upgraded:
  libssl3t64 openssl tzdata
3 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.
Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Inst openssl [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64]) []
Inst tzdata [2025b-4] (2025b-4+deb13u1 Debian:13.2/stable [all])
Inst linux-image-6.12.57+deb13-amd64 (6.12.57-1 Debian:13.2/stable, Debian-Security:13/stable-security [amd64])
Conf libssl3t64 (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Conf openssl (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
`;
    const p = parseAptSimulate(out);
    expect(p).toHaveLength(4);
    expect(p[0]).toEqual({ name: 'libssl3t64', current: '3.5.1-1', candidate: '3.5.1-1+deb13u1', security: true, origin: 'Debian-Security' });
    expect(p.find((x) => x.name === 'tzdata')).toEqual({ name: 'tzdata', current: '2025b-4', candidate: '2025b-4+deb13u1', security: false, origin: 'Debian' });
    expect(p.find((x) => x.name.startsWith('linux-image'))).toMatchObject({ current: null, security: true });
  });

  it('parses apt list --upgradable', () => {
    const out = `Listing...
nodejs/nodistro 26.15.1-1nodesource1 amd64 [upgradable from: 26.14.0-1nodesource1]
openssl/stable-security 3.5.1-1+deb13u1 amd64 [upgradable from: 3.5.1-1]
`;
    const p = parseAptListUpgradable(out);
    expect(p[0]).toEqual({ name: 'openssl', current: '3.5.1-1', candidate: '3.5.1-1+deb13u1', security: true, origin: 'stable-security' });
    expect(p[1]).toMatchObject({ name: 'nodejs', security: false });
  });

  it('parses debsecan output', () => {
    const out = `CVE-2025-0001 libc6 (low urgency)
CVE-2025-1234 libssl3t64 (fixed, remotely exploitable, high urgency)
CVE-2025-1234 openssl (fixed, remotely exploitable, high urgency)
CVE-2025-1234 openssl (fixed, remotely exploitable, high urgency)
CVE-2024-9999 bash (medium urgency)
TEMP-0000000-1A2B3C perl
CVE-2023-5555 tar (unimportant)
garbage line
`;
    const r = parseDebsecan(out);
    expect(r.total).toBe(5);
    expect(r.fixable).toBe(1);
    expect(r.items[0]).toEqual({ cve: 'CVE-2025-1234', package: 'libssl3t64', fixed: true, severity: 'high', remote: true });
    expect(r.items.map((i) => i.severity)).toEqual(['high', 'high', 'medium', 'low', 'unknown', 'unknown']);
    expect(r.items).toHaveLength(6);
  });

  it('ignores kernel packages for the reboot hint in a container', () => {
    const pkgs = ['linux-image-6.12.57+deb13-amd64', 'linux-headers-6.12.57+deb13-amd64'];
    expect(rebootNeeded({ flag: true, packages: pkgs, container: true })).toEqual({ rebootRequired: false, rebootPackages: [] });
    expect(rebootNeeded({ flag: true, packages: [...pkgs, 'libc6'], container: true })).toEqual({ rebootRequired: true, rebootPackages: ['libc6'] });
    expect(rebootNeeded({ flag: true, packages: pkgs, container: false }).rebootRequired).toBe(true);
    expect(rebootNeeded({ flag: false, packages: [], container: true }).rebootRequired).toBe(false);
  });

  it('reads os-release', () => {
    expect(parseOsRelease('PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nVERSION_CODENAME=trixie\n')).toEqual({ PRETTY_NAME: 'Debian GNU/Linux 13 (trixie)', VERSION_CODENAME: 'trixie' });
  });

  it('writes and reads the unattended-upgrades drop-in', () => {
    const c = unattendedConfig({ enabled: true, securityOnly: true, rebootTime: '04:00' });
    expect(c).toContain('APT::Periodic::Unattended-Upgrade "1";');
    expect(c).toContain('#clear Unattended-Upgrade::Origins-Pattern;');
    expect(c).toContain('Unattended-Upgrade::Automatic-Reboot-Time "04:00";');
    expect(c).not.toContain('label=Debian";');
    expect(parseUnattendedConfig(c)).toEqual({ enabled: true, securityOnly: true, rebootTime: '04:00' });
    const all = unattendedConfig({ enabled: false, securityOnly: false, rebootTime: null });
    expect(all).toContain('APT::Periodic::Unattended-Upgrade "0";');
    expect(all).toContain('Unattended-Upgrade::Automatic-Reboot "false";');
    expect(all).toContain('-updates,label=Debian";');
    expect(parseUnattendedConfig('// not ours')).toBeNull();
  });
});

// The helper runs as root next to /var/lib/restream, which belongs to restream: links there must not lead it astray.
describe('root helper and links in the restream data directory', () => {
  const asRoot = process.getuid?.() === 0;
  const NOBODY = 65534;
  let base = '';
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), 'restream-links-'));
    chmodSync(base, 0o755);
  });
  afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });

  it.runIf(asRoot)('writes the updater request as the user, owned by the user', async () => {
    const dir = path.join(base, 'update-request');
    mkdirSync(dir); execFileSync('chown', [`${NOBODY}:${NOBODY}`, dir]);
    await writeRequestAsUser(dir, '{"channel":"test"}', { uid: NOBODY, gid: NOBODY });
    const st = statSync(path.join(dir, 'request.json'));
    expect(st.uid).toBe(NOBODY);
    expect(st.mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(path.join(dir, 'request.json'), 'utf8'))).toEqual({ channel: 'test' });
  });

  it.runIf(asRoot)('does not write through a link to a directory the user may not write', async () => {
    const target = path.join(base, 'etc');
    mkdirSync(target, { mode: 0o755 });
    symlinkSync(target, path.join(base, 'update-request'));
    await expect(writeRequestAsUser(path.join(base, 'update-request'), '{}', { uid: NOBODY, gid: NOBODY })).rejects.toThrow(/request\.json failed/);
    expect(existsSync(path.join(target, 'request.json'))).toBe(false);
  });

  it('refuses root as the user', async () => {
    await expect(writeRequestAsUser(base, '{}', { uid: 0, gid: 0 })).rejects.toThrow(/invalid uid/);
  });

  it.runIf(asRoot)('removes a link in place of the request directory instead of reading or deleting its target', () => {
    const helper = path.join(__dirname, '..', '..', 'deploy', 'ops', 'restream-ops.mjs');
    const target = path.join(base, 'elsewhere');
    mkdirSync(target);
    writeFileSync(path.join(target, 'request.json'), JSON.stringify({ id: uuid(7), action: 'os-check', params: {} }));
    const link = path.join(base, 'ops-request');
    symlinkSync(target, link);
    const statusDir = path.join(base, 'status');
    let code = 0;
    try {
      execFileSync(process.execPath, [helper, '--from-request'], { env: { ...process.env, OPS_REQUEST_DIR: link, OPS_STATUS_DIR: statusDir }, stdio: 'pipe' });
    } catch (e) { code = (e as { status: number }).status; }
    expect(code).toBe(2);
    expect(existsSync(path.join(target, 'request.json'))).toBe(true);
    expect(() => lstatSync(link)).toThrow();
    expect(JSON.parse(readFileSync(path.join(statusDir, 'status.json'), 'utf8'))).toMatchObject({ state: 'failed', step: 'validate' });
  });
});
