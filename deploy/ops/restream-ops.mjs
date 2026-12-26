#!/usr/bin/env node
// Restream ops helper. Runs as root, started by restream-ops.service when the web console drops a request file
// (see docs/API_CONTRACT_SYSTEM.md). Only node: built-ins, so it works before and after `npm ci`.
//
//   restream-ops.mjs [--from-request]   handle $OPS_REQUEST_DIR/request.json
//   restream-ops.mjs --stdin            handle one firewall-apply or firewall-disable read from stdin, started by root
//                                       (restream-cli firewall-enable/-disable): a firewall is applied at once,
//                                       without the rollback timer that protects changes made in the console
//   restream-ops.mjs --rollback <id>    undo firewall apply <id> unless it was confirmed (rollback timer)
//   restream-ops.mjs --refresh          rewrite os.json and firewall.json without touching anything (installer)
//
// The request file is written by the unprivileged app: it is read with O_NOFOLLOW, at most 64 KB, and validated
// strictly. Whatever its owner, a request file always gets the rollback timer: only --stdin skips it, and only root
// can start the helper that way.
import { spawn } from 'node:child_process';
import {
  accessSync, appendFileSync, chmodSync, chownSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_REQUEST_BYTES, ValidationError, parseRequest } from './lib/validate.mjs';
import { configHash, deleteScript, generateRuleset, otherFirewallCommands, TABLE } from './lib/firewall.mjs';
import { writeRequestAsUser } from './lib/userfile.mjs';
import {
  UNATTENDED_FILE, firstVersion, rebootNeeded, parseAptListUpgradable, parseAptSimulate, parseDebsecan, parseOsRelease,
  parseUnattendedConfig, unattendedConfig,
} from './lib/apt.mjs';

const SELF = fileURLToPath(import.meta.url);
const ENV_FILE = process.env.ENV_FILE || '/etc/restream/restream.env';
const REQUEST_DIR = process.env.OPS_REQUEST_DIR || '/var/lib/restream/ops-request';
const STATUS_DIR = process.env.OPS_STATUS_DIR || '/var/lib/restream-ops';
const REQUEST = path.join(REQUEST_DIR, 'request.json');
const LOG = path.join(STATUS_DIR, 'ops.log');
const LOCK = '/run/restream-ops.lock';
const FW_ETC = '/etc/restream-firewall';
const FW_RULESET = path.join(FW_ETC, 'ruleset.nft');
const FW_STATE = path.join(FW_ETC, 'state.json');
const FW_RUN = '/run/restream-firewall';
const FW_PENDING = path.join(FW_RUN, 'pending.json');
const FW_CANDIDATE = path.join(FW_RUN, 'candidate.nft');
const ROLLBACK_SECONDS = 60;
const ROLLBACK_UNIT = 'restream-firewall-rollback';
const NODE = process.execPath;

const now = () => new Date().toISOString();

// --- Files -----------------------------------------------------------------------------------------------
let restreamGid = null;
function gid() {
  if (restreamGid !== null) return restreamGid;
  try {
    const line = readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith('restream:'));
    restreamGid = line ? Number(line.split(':')[2]) : -1;
  } catch { restreamGid = -1; }
  return restreamGid;
}
/** Writes a file the app may read: 0640 root:restream, atomically. */
function writeShared(file, content) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, { mode: 0o640 });
  chmodSync(tmp, 0o640);
  if (gid() >= 0) chownSync(tmp, 0, gid());
  renameSync(tmp, file);
}
const writeJson = (file, v) => writeShared(file, `${JSON.stringify(v, null, 2)}\n`);
function readJson(file, def = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return def; }
}
function writePrivate(file, content, mode = 0o600) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

function ensureStatusDir() {
  mkdirSync(STATUS_DIR, { recursive: true });
  chmodSync(STATUS_DIR, 0o750);
  if (gid() >= 0) chownSync(STATUS_DIR, 0, gid());
}

// --- Log and status ----------------------------------------------------------------------------------------
function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}\n`;
  try { appendFileSync(LOG, line); } catch { /* status dir missing */ }
  if (process.stdout.isTTY) process.stdout.write(line);
}
function resetLog() {
  writeShared(LOG, '');
}

let current = null;
function status(state, step, message = '') {
  if (!current) return;
  writeJson(path.join(STATUS_DIR, 'status.json'), {
    id: current.id, action: current.action, state, step, startedAt: current.startedAt,
    finishedAt: state === 'running' ? null : now(), message,
  });
}

// --- Commands ----------------------------------------------------------------------------------------------
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** Runs a command without a shell. Output goes to the log (unless quiet) and is returned. */
function run(cmd, args = [], { env = {}, quiet = false, timeout = 30 * 60_000, input } = {}) {
  return new Promise((resolve) => {
    let out = ''; let err = '';
    let child;
    try {
      child = spawn(cmd, args, {
        env: { PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', ...env },
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) { resolve({ code: 127, out: '', err: String(e) }); return; }
    // Own timer: spawn's `timeout` option keeps the process alive when the command does not exist.
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    const done = (r) => { clearTimeout(timer); resolve(r); };
    if (input !== undefined) child.stdin.end(input);
    child.stdout.on('data', (d) => { out += d; if (!quiet) appendLog(d); });
    child.stderr.on('data', (d) => { err += d; if (!quiet) appendLog(d); });
    child.on('error', (e) => done({ code: 127, out, err: err + String(e) }));
    child.on('close', (code) => done({ code: code ?? 1, out, err }));
  });
}
function appendLog(d) { try { appendFileSync(LOG, d); } catch { /* ignore */ } }
/** Whether a command exists on the helper's PATH (a lookup, no shell started). */
const has = async (cmd) => PATH.split(':').some((dir) => {
  try { accessSync(path.join(dir, cmd), constants.X_OK); return true; } catch { return false; }
});

const APT_ENV = { DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_MODE: 'a', APT_LISTCHANGES_FRONTEND: 'none' };
const APT_OPTS = ['-o', 'DPkg::Lock::Timeout=300', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold'];

// --- Lock: one action at a time ------------------------------------------------------------------------------
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function withLock(fn, waitMs = 0) {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(LOCK, 'wx', 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch {
      const pid = Number(readFileSync(LOCK, 'utf8').trim() || 0);
      if (!pid || !pidAlive(pid)) { rmSync(LOCK, { force: true }); continue; }
      if (Date.now() > until) throw new Error('another ops action is running');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  try { return await fn(); } finally { rmSync(LOCK, { force: true }); }
}

// --- Machine information ----------------------------------------------------------------------------------------
function envValue(key) {
  try {
    const m = new RegExp(`^${key}=(.*)$`, 'm').exec(readFileSync(ENV_FILE, 'utf8'));
    return m ? m[1].trim() : '';
  } catch { return ''; }
}
function portFromEnv(key, def) {
  const v = envValue(key);
  return /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535 ? Number(v) : def;
}
async function sshPorts() {
  const r = await run('sshd', ['-T'], { quiet: true, timeout: 10_000 });
  const ports = [...r.out.matchAll(/^port (\d+)$/gm)].map((m) => Number(m[1])).filter((p) => p >= 1 && p <= 65535);
  return ports.length ? [...new Set(ports)] : [22];
}
async function machinePorts() {
  return {
    ssh: await sshPorts(), http: 80, https: 443,
    rtmp: portFromEnv('RTMP_PORT', 1935), srt: portFromEnv('SRT_PORT', 8890), webrtc: portFromEnv('WEBRTC_PORT', 8189),
  };
}

async function osInfo() {
  let rel = {};
  try { rel = parseOsRelease(readFileSync('/etc/os-release', 'utf8')); } catch { /* ignore */ }
  const [virt, container, arch] = await Promise.all([
    run('systemd-detect-virt', [], { quiet: true, timeout: 5000 }).then((r) => r.out.trim() || 'none'),
    run('systemd-detect-virt', ['-c'], { quiet: true, timeout: 5000 }).then((r) => r.code === 0),
    run('dpkg', ['--print-architecture'], { quiet: true }).then((r) => r.out.trim() || os.arch()),
  ]);
  return { name: rel.PRETTY_NAME || os.type(), codename: rel.VERSION_CODENAME || '', kernel: os.release(), virtualization: virt, container, arch };
}

async function components() {
  const v = async (cmd, args, re) => {
    const r = await run(cmd, args, { quiet: true, timeout: 10_000 });
    return r.code === 0 || r.out || r.err ? firstVersion(`${r.out}\n${r.err}`, re) : null;
  };
  const [mediamtx, ffmpeg, postgres, nginx] = await Promise.all([
    existsSync('/usr/local/bin/mediamtx') ? v('/usr/local/bin/mediamtx', ['--version'], /v\d+\.\d+\.\d+/) : null,
    (await has('ffmpeg')) ? v('ffmpeg', ['-version'], /(?<=version )n?[\w.:~+-]+/) : null,
    (await has('psql')) ? v('psql', ['--version'], /\d+\.\d+/) : null,
    (await has('nginx')) ? v('nginx', ['-v'], /(?<=nginx\/)[\d.]+/) : null,
  ]);
  return [
    { id: 'node', version: process.versions.node },
    { id: 'mediamtx', version: mediamtx }, { id: 'ffmpeg', version: ffmpeg }, { id: 'postgres', version: postgres }, { id: 'nginx', version: nginx },
  ];
}

async function upgradable() {
  const sim = await run('apt-get', ['-s', '-o', 'Debug::NoLocking=1', 'full-upgrade'], { quiet: true, env: APT_ENV });
  if (sim.code === 0) return parseAptSimulate(sim.out);
  const list = await run('apt', ['list', '--upgradable'], { quiet: true, env: APT_ENV });
  return parseAptListUpgradable(list.out);
}

async function rebootState(info) {
  let packages = [];
  const flag = existsSync('/run/reboot-required') || existsSync('/var/run/reboot-required');
  try { packages = readFileSync('/run/reboot-required.pkgs', 'utf8').split('\n').map((x) => x.trim()).filter(Boolean); } catch { /* none */ }
  const state = rebootNeeded({ flag, packages: [...new Set(packages)], container: info.container });
  // In a VM or on bare metal, needrestart also knows about a newer kernel. In a container the kernel is the host's.
  if (!info.container && (await has('needrestart'))) {
    const r = await run('needrestart', ['-b', '-k'], { quiet: true, timeout: 60_000 });
    const ksta = /NEEDRESTART-KSTA: (\d)/.exec(r.out)?.[1];
    if (ksta === '2' || ksta === '3') {
      state.rebootRequired = true;
      if (!state.rebootPackages.some((p) => p.startsWith('linux-image'))) state.rebootPackages.push('linux-image');
    }
  }
  return state;
}

function autoUpdatesState() {
  try { return parseUnattendedConfig(readFileSync(UNATTENDED_FILE, 'utf8')) ?? { enabled: false, securityOnly: true, rebootTime: null }; } catch {
    return { enabled: false, securityOnly: true, rebootTime: null };
  }
}

async function writeOsJson(info) {
  // Independent read-only commands: run side by side (the apt simulation is the slow one).
  const [packages, reboot, comps] = await Promise.all([upgradable(), rebootState(info), components()]);
  const { codename: _c, container: _k, ...osPublic } = info;
  writeJson(path.join(STATUS_DIR, 'os.json'), {
    os: osPublic, checkedAt: now(), packages, securityCount: packages.filter((p) => p.security).length,
    ...reboot, autoUpdates: autoUpdatesState(), components: comps,
  });
  return packages;
}

// --- Actions: system packages -------------------------------------------------------------------------------------
async function osCheck() {
  status('running', 'apt-update');
  log('apt-get update');
  const r = await run('apt-get', ['update', '-o', 'DPkg::Lock::Timeout=300'], { env: APT_ENV });
  if (r.code !== 0) throw new Error('apt-get update failed (no network or a broken source?)');
  status('running', 'check');
  const packages = await writeOsJson(await osInfo());
  log(`${packages.length} package(s) can be upgraded, ${packages.filter((p) => p.security).length} security update(s).`);
  return `${packages.length} upgradable`;
}

async function osUpgrade({ securityOnly }) {
  status('running', 'apt-update');
  log('apt-get update');
  if ((await run('apt-get', ['update', '-o', 'DPkg::Lock::Timeout=300'], { env: APT_ENV })).code !== 0) throw new Error('apt-get update failed');
  status('running', 'upgrade');
  let r;
  if (securityOnly) {
    // apt has no security-only mode: upgrade exactly the packages whose candidate comes from a security origin.
    const names = (await upgradable()).filter((p) => p.security && p.current).map((p) => p.name);
    if (!names.length) { log('No security updates.'); } else {
      log(`apt-get install --only-upgrade ${names.join(' ')}`);
      r = await run('apt-get', ['-y', ...APT_OPTS, 'install', '--only-upgrade', ...names], { env: APT_ENV });
    }
  } else {
    log('apt-get full-upgrade');
    r = await run('apt-get', ['-y', ...APT_OPTS, 'full-upgrade'], { env: APT_ENV });
  }
  if (r && r.code !== 0) throw new Error('apt-get failed, see the log');
  await run('apt-get', ['-y', '-o', 'DPkg::Lock::Timeout=300', 'autoremove', '--purge'], { env: APT_ENV });
  if (await has('needrestart')) {
    status('running', 'restart-services');
    log('needrestart -r a');
    await run('needrestart', ['-r', 'a', '-q'], { env: APT_ENV, timeout: 10 * 60_000 });
  }
  status('running', 'check');
  const left = await writeOsJson(await osInfo());
  return `done, ${left.length} package(s) left`;
}

async function reboot() {
  log(`Rebooting in 5 seconds (requested by ${current.requestedBy || 'unknown'}).`);
  const r = await run('systemd-run', ['--unit=restream-reboot', '--on-active=5', '/bin/systemctl', 'reboot'], { quiet: true });
  if (r.code !== 0) spawn('/bin/sh', ['-c', 'sleep 5; systemctl reboot'], { detached: true, stdio: 'ignore' }).unref();
  return 'rebooting in 5 seconds';
}

async function autoUpdates(params) {
  if (!(await has('unattended-upgrade'))) {
    log('Installing unattended-upgrades');
    const r = await run('apt-get', ['install', '-y', '-o', 'DPkg::Lock::Timeout=300', 'unattended-upgrades'], { env: APT_ENV });
    if (r.code !== 0) throw new Error('could not install unattended-upgrades');
  }
  writeFileSync(UNATTENDED_FILE, unattendedConfig(params), { mode: 0o644 });
  log(`Automatic updates ${params.enabled ? 'on' : 'off'}${params.enabled ? `, ${params.securityOnly ? 'security only' : 'all updates'}, reboot ${params.rebootTime ?? 'never'}` : ''}.`);
  const osFile = path.join(STATUS_DIR, 'os.json');
  const cur = readJson(osFile);
  if (cur) writeJson(osFile, { ...cur, autoUpdates: autoUpdatesState() });
  return 'saved';
}

async function securityScan() {
  if (!(await has('debsecan'))) {
    log('Installing debsecan');
    const r = await run('apt-get', ['install', '-y', '-o', 'DPkg::Lock::Timeout=300', 'debsecan'], { env: APT_ENV });
    if (r.code !== 0) throw new Error('could not install debsecan');
  }
  const info = await osInfo();
  const args = info.codename && /^[a-z]+$/.test(info.codename) ? ['--suite', info.codename] : [];
  status('running', 'scan');
  log(`debsecan ${args.join(' ')}`);
  const r = await run('debsecan', args, { quiet: true, timeout: 10 * 60_000 });
  if (r.code !== 0) { appendLog(r.err); throw new Error('debsecan failed (it downloads data from security-tracker.debian.org)'); }
  const result = parseDebsecan(r.out);
  writeJson(path.join(STATUS_DIR, 'cves.json'), { scannedAt: now(), os: result });
  log(`${result.total} known vulnerabilit${result.total === 1 ? 'y' : 'ies'}, ${result.fixable} fixable by updating.`);
  return `${result.total} found, ${result.fixable} fixable`;
}

/** Like server/src/lib/updates.ts requestUpdate: the updater's request file, owned by restream. */
async function requestAppUpdate(channel) {
  const dir = process.env.UPDATE_REQUEST_DIR || '/var/lib/restream/update-request';
  const user = readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith('restream:'));
  if (!user) throw new Error('user restream not found');
  const [uid, ugid] = user.split(':').slice(2, 4).map(Number);
  if (!(uid > 0) || !(ugid > 0)) throw new Error('user restream has an invalid uid');
  let from = 'unknown';
  try { from = JSON.parse(readFileSync('/opt/restream/build-info.json', 'utf8')).commit ?? 'unknown'; } catch { /* ignore */ }
  await writeRequestAsUser(dir, JSON.stringify({ channel, requestedBy: current.requestedBy, requestedAt: now(), from }), { uid, gid: ugid, node: NODE });
}

async function upgradeAll({ channel }) {
  await osUpgrade({ securityOnly: false });
  status('running', 'app-update');
  log(`Starting the Restream update (channel ${channel}).`);
  await requestAppUpdate(channel);
  return `system packages updated; Restream update (${channel}) started`;
}

// --- Actions: firewall ------------------------------------------------------------------------------------------
async function nftSupported() { return (await run('nft', ['list', 'tables'], { quiet: true, timeout: 10_000 })).code === 0; }
async function tableActive() { return (await run('nft', ['list', 'table', 'inet', TABLE], { quiet: true, timeout: 10_000 })).code === 0; }
/** Runs an nft script. nft refuses `-f -` from a pipe ("not a regular file"), so it goes through a private file. */
async function nftScript(script, check = false) {
  const file = path.join(FW_RUN, `script-${process.pid}-${Date.now()}.nft`);
  writePrivate(file, script);
  try {
    return await run('nft', [...(check ? ['-c'] : []), '-f', file], { timeout: 30_000 });
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * The other firewall that is active now (and would be in the way), if any. ufw counts only while its unit runs:
 * `ufw status` reads ENABLED from ufw.conf, which stays "yes" while it is only stopped for a pending apply.
 */
async function otherFirewall() {
  if ((await has('ufw')) && (await run('systemctl', ['is-active', '--quiet', 'ufw'], { quiet: true })).code === 0
    && /^Status: active/m.test((await run('ufw', ['status'], { quiet: true })).out)) return 'ufw';
  if ((await run('systemctl', ['is-active', '--quiet', 'firewalld'], { quiet: true })).code === 0) return 'firewalld';
  return null;
}
/**
 * Turns the other firewall off. Until a change is confirmed only for now (`systemctl stop`, which removes its
 * rules but keeps it enabled): a reboot or a crash within the waiting time brings it back by itself, together with
 * the last confirmed Restream rules. `permanent` (confirm, or the shell without timer) also disables it.
 */
async function stopOther(name, permanent) {
  log(permanent ? `Turning off ${name} for good (the Restream firewall replaces it).` : `Stopping ${name} until the change is confirmed.`);
  for (const [cmd, args] of otherFirewallCommands(name, permanent ? 'disable' : 'stop')) await run(cmd, args);
}
/** Undoes stopOther, stopped for now or disabled for good. */
async function startOther(name) {
  if (!name) return;
  log(`Turning ${name} on again.`);
  for (const [cmd, args] of otherFirewallCommands(name, 'start')) await run(cmd, args);
}

async function cancelRollbackTimer() {
  await run('systemctl', ['stop', `${ROLLBACK_UNIT}.timer`, `${ROLLBACK_UNIT}.service`], { quiet: true });
  await run('systemctl', ['reset-failed', `${ROLLBACK_UNIT}.timer`, `${ROLLBACK_UNIT}.service`], { quiet: true });
}

async function writeFirewallJson(message = '') {
  const supported = await nftSupported();
  const active = supported && await tableActive();
  const pending = readJson(FW_PENDING);
  const state = readJson(FW_STATE, {});
  const [dropped, otherFw, ports] = await Promise.all([
    active ? run('nft', ['list', 'counter', 'inet', TABLE, 'dropped'], { quiet: true }).then((r) => {
      const m = /packets (\d+)/.exec(r.out);
      return m ? Number(m[1]) : null;
    }) : null,
    supported ? otherFirewall() : null,
    machinePorts(),
  ]);
  writeJson(path.join(STATUS_DIR, 'firewall.json'), {
    supported, active,
    pending: pending ? { confirmBefore: pending.confirmBefore, loadedAt: pending.appliedAt } : null,
    appliedAt: active ? (pending?.appliedAt ?? state.appliedAt ?? null) : null,
    appliedHash: active ? (pending?.hash ?? state.appliedHash ?? null) : null,
    otherFirewall: otherFw,
    counters: { dropped },
    // SSH ports from `sshd -T` (the app cannot read them) and the media ports, as the ruleset uses them.
    ports,
    message,
    updatedAt: now(),
  });
}

/** `direct`: started by root from the shell (--stdin), applied without the rollback timer. */
async function firewallApply({ config }, { direct = false } = {}) {
  if (!(await has('nft')) || !(await nftSupported())) {
    await writeFirewallJson('nftables is not available here (missing, or not allowed in this container).');
    throw new Error('nftables is not available');
  }
  const ports = await machinePorts();
  const script = generateRuleset(config, ports);
  status('running', 'check');
  log(`Ports: SSH ${ports.ssh.join(',')}, web 80/443, RTMP ${ports.rtmp}, SRT ${ports.srt}, WebRTC ${ports.webrtc}.`);
  const check = await nftScript(script, true);
  if (check.code !== 0) throw new Error('the generated ruleset was refused by nft -c');

  const hash = configHash(config);
  const previous = readJson(FW_PENDING);
  await cancelRollbackTimer();
  const other = await otherFirewall();
  if (other) await stopOther(other, direct);
  const disabledOther = other ?? previous?.disabledOther ?? null;

  status('running', 'load');
  const load = await nftScript(script);
  if (load.code !== 0) {
    await startOther(other);
    throw new Error('loading the ruleset failed');
  }
  const appliedAt = now();
  writePrivate(FW_CANDIDATE, script);

  if (direct) {
    rmSync(FW_PENDING, { force: true });
    await persist(script, hash, appliedAt, disabledOther);
    log('Firewall on (no rollback timer, requested from the shell).');
    await writeFirewallJson('');
    return 'applied';
  }
  const confirmBefore = new Date(Date.now() + ROLLBACK_SECONDS * 1000).toISOString();
  writePrivate(FW_PENDING, JSON.stringify({ id: current.id, confirmBefore, appliedAt, hash, disabledOther }));
  const timer = await run('systemd-run', [
    `--unit=${ROLLBACK_UNIT}`, `--on-active=${ROLLBACK_SECONDS}`, '--timer-property=AccuracySec=1s',
    NODE, SELF, '--rollback', current.id,
  ], { quiet: true });
  if (timer.code !== 0) {
    // No systemd-run: a detached process (restream-ops.service uses KillMode=process so it survives).
    spawn(NODE, [SELF, '--rollback', current.id, '--delay', String(ROLLBACK_SECONDS)], { detached: true, stdio: 'ignore' }).unref();
  }
  log(`Firewall loaded. It is rolled back at ${confirmBefore} unless the console confirms it.`);
  await writeFirewallJson('');
  return `applied, confirm before ${confirmBefore}`;
}

async function persist(script, hash, appliedAt, disabledOther) {
  mkdirSync(FW_ETC, { recursive: true, mode: 0o700 });
  writePrivate(FW_RULESET, script);
  const state = readJson(FW_STATE, {});
  // Stopped for the waiting time only: now that the change is confirmed, disable it for good.
  if (disabledOther && !state.disabledOther) await stopOther(disabledOther, true);
  writePrivate(FW_STATE, JSON.stringify({ appliedAt, appliedHash: hash, disabledOther: state.disabledOther ?? disabledOther ?? null }));
  await run('systemctl', ['enable', 'restream-firewall.service'], { quiet: true });
}

async function firewallConfirm() {
  const pending = readJson(FW_PENDING);
  if (!pending) { await writeFirewallJson('Nothing to confirm.'); throw new Error('nothing to confirm'); }
  await cancelRollbackTimer();
  let script;
  try { script = readFileSync(FW_CANDIDATE, 'utf8'); } catch { throw new Error('the applied ruleset is missing'); }
  await persist(script, pending.hash, pending.appliedAt, pending.disabledOther);
  rmSync(FW_PENDING, { force: true });
  log('Firewall confirmed; it is loaded at boot from now on.');
  await writeFirewallJson('');
  return 'confirmed';
}

/** Restores the last confirmed state (or no Restream table at all) and the other firewall. */
async function rollback(id) {
  const pending = readJson(FW_PENDING);
  if (!pending || pending.id !== id) return 'nothing to roll back';
  log('No confirmation received: restoring the previous firewall.');
  const r = existsSync(FW_RULESET) ? await nftScript(readFileSync(FW_RULESET, 'utf8')) : await nftScript(deleteScript());
  if (r.code !== 0) await nftScript(deleteScript());
  const state = readJson(FW_STATE, {});
  if (pending.disabledOther && !state.disabledOther) await startOther(pending.disabledOther);
  rmSync(FW_PENDING, { force: true });
  await writeFirewallJson(`Rolled back at ${now()}: the change was not confirmed within ${ROLLBACK_SECONDS} seconds.`);
  return 'rolled back';
}

async function firewallDisable() {
  await cancelRollbackTimer();
  const pending = readJson(FW_PENDING);
  const state = readJson(FW_STATE, {});
  if (await has('nft')) await nftScript(deleteScript());
  rmSync(FW_RULESET, { force: true });
  rmSync(FW_STATE, { force: true });
  rmSync(FW_PENDING, { force: true });
  rmSync(FW_CANDIDATE, { force: true });
  await run('systemctl', ['disable', 'restream-firewall.service'], { quiet: true });
  await startOther(state.disabledOther ?? pending?.disabledOther ?? null);
  log('Restream firewall off.');
  await writeFirewallJson('');
  return 'disabled';
}

// --- Main ------------------------------------------------------------------------------------------------
/** Reads the request without following links; returns { text } (or { error }) or null. */
function takeRequest() {
  // The request directory lies in /var/lib/restream, which restream owns: a link there would make us read and
  // delete a request.json elsewhere. Remove the link (not its target); the app makes the directory again.
  try {
    if (lstatSync(REQUEST_DIR).isSymbolicLink()) {
      rmSync(REQUEST_DIR, { force: true });
      return { text: '', error: 'the request directory is a link' };
    }
  } catch { /* missing: ENOENT below */ }
  let fd;
  try { fd = openSync(REQUEST, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    if (e.code === 'ENOENT') return null;
    // A link or something else unreadable: remove it, or the path unit would start us again and again.
    rmSync(REQUEST, { force: true });
    return { text: '', error: 'unreadable request' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { text: '', error: 'not a regular file' };
    const buf = Buffer.alloc(MAX_REQUEST_BYTES + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_REQUEST_BYTES) return { text: '', error: 'too large' };
    return { text: buf.subarray(0, n).toString('utf8') };
  } finally {
    closeSync(fd);
    rmSync(REQUEST, { force: true });
  }
}

const handlers = {
  'os-check': () => osCheck(),
  'os-upgrade': (p) => osUpgrade(p),
  reboot: () => reboot(),
  'auto-updates': (p) => autoUpdates(p),
  'security-scan': () => securityScan(),
  'firewall-apply': (p, opts) => firewallApply(p, opts),
  'firewall-confirm': () => firewallConfirm(),
  'firewall-disable': () => firewallDisable(),
  'upgrade-all': (p) => upgradeAll(p),
};

/**
 * Validates and runs one request; returns the exit code. `direct`: from root's stdin (no rollback timer).
 * `waitMs`: how long to wait for another action to finish.
 */
async function handle(raw, { direct = false, waitMs = 0 } = {}) {
  ensureStatusDir();
  let req;
  try {
    if (raw.error) throw new ValidationError('', raw.error);
    req = parseRequest(raw.text);
    // The shell path exists for restream-cli's firewall commands only; everything else goes through the console.
    if (direct && !STDIN_ACTIONS.includes(req.action)) throw new ValidationError('action', 'not accepted on stdin');
  } catch (e) {
    current = { id: null, action: null, startedAt: now() };
    resetLog();
    log(`Request refused: ${e.message}`);
    status('failed', 'validate', `Request refused: ${e.message}`);
    if (direct) console.error(`restream-ops: request refused: ${e.message}`);
    return 2;
  }
  current = { ...req, startedAt: now() };
  return withLock(async () => {
    resetLog();
    log(`${req.action} requested by ${req.requestedBy || 'unknown'} (${req.id}).`);
    status('running', 'start');
    try {
      const msg = await handlers[req.action](req.params, { direct });
      status('success', 'done', msg ?? '');
      if (direct) console.log(msg ?? 'done');
      // Firewall counters and state are refreshed with every action.
      if (!req.action.startsWith('firewall-')) await writeFirewallJson(readJson(path.join(STATUS_DIR, 'firewall.json'))?.message ?? '').catch(() => {});
      return 0;
    } catch (e) {
      log(`FAILED: ${e.message}`);
      status('failed', 'done', e.message);
      if (direct) console.error(`restream-ops: ${e.message}`);
      return 1;
    }
  }, waitMs).catch((e) => {
    status('failed', 'lock', e.message);
    if (direct) console.error(`restream-ops: ${e.message}`);
    return 1;
  });
}

const STDIN_ACTIONS = ['firewall-apply', 'firewall-disable'];

async function fromRequest() {
  const raw = takeRequest();
  return raw ? handle(raw) : 0;
}

/** One request from stdin (restream-cli pipes the request that the app printed). */
function fromStdin() {
  let text;
  try { text = readFileSync(0); } catch (e) { return { text: '', error: `stdin: ${e.message}` }; }
  if (text.length > MAX_REQUEST_BYTES) return { text: '', error: 'too large' };
  return { text: text.toString('utf8') };
}

async function main(argv) {
  if (process.getuid && process.getuid() !== 0) { console.error('restream-ops must run as root'); return 1; }
  const i = argv.indexOf('--rollback');
  if (i !== -1) {
    const id = argv[i + 1] ?? '';
    const d = argv.indexOf('--delay');
    if (d !== -1) await new Promise((r) => setTimeout(r, Math.min(Number(argv[d + 1]) || 0, 600) * 1000));
    ensureStatusDir();
    return withLock(async () => { log(await rollback(id)); return 0; }, 10 * 60_000);
  }
  if (argv.includes('--refresh')) {
    ensureStatusDir();
    return withLock(async () => {
      await Promise.all([
        writeFirewallJson(readJson(path.join(STATUS_DIR, 'firewall.json'))?.message ?? ''),
        osInfo().then(writeOsJson),
      ]);
      return 0;
    }, 60_000);
  }
  if (argv.includes('--stdin')) return handle(fromStdin(), { direct: true, waitMs: 120_000 });
  return fromRequest();
}

process.exitCode = await main(process.argv.slice(2));
