// Strict validation of what the unprivileged app hands to the root helper. Nothing here trusts its input:
// unknown actions, unknown fields, wrong types and oversized values are all refused.
import { isIP } from 'node:net';

export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_LIST = 256;
export const ACTIONS = [
  'os-check', 'os-upgrade', 'reboot', 'auto-updates', 'security-scan',
  'firewall-apply', 'firewall-confirm', 'firewall-disable', 'upgrade-all',
];

export class ValidationError extends Error {
  constructor(path, message) {
    super(`${path || 'request'}: ${message}`);
    this.path = path;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function onlyKeys(obj, allowed, path) {
  if (!isObj(obj)) throw new ValidationError(path, 'must be an object');
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw new ValidationError(path ? `${path}.${k}` : k, 'unknown field');
}
function bool(v, path) {
  if (typeof v !== 'boolean') throw new ValidationError(path, 'must be true or false');
  return v;
}
function str(v, path, max, re) {
  if (typeof v !== 'string' || v.length > max) throw new ValidationError(path, `must be a string of at most ${max} characters`);
  if (re && !re.test(v)) throw new ValidationError(path, 'has an invalid format');
  return v;
}
function list(v, path) {
  if (!Array.isArray(v)) throw new ValidationError(path, 'must be a list');
  if (v.length > MAX_LIST) throw new ValidationError(path, `has more than ${MAX_LIST} entries`);
  return v;
}

/**
 * Normalises an IPv4/IPv6 address or CIDR prefix: a bare address gets /32 or /128, host bits must be zero is NOT
 * required (nft masks them), but the prefix length must fit the family. Returns { cidr, family } or null.
 */
export function parseCidr(input) {
  if (typeof input !== 'string' || input.length > 64) return null;
  const s = input.trim();
  const slash = s.indexOf('/');
  const addr = slash === -1 ? s : s.slice(0, slash);
  const family = isIP(addr);
  if (!family) return null;
  // Zone ids (fe80::1%eth0) are meaningless in a firewall rule.
  if (addr.includes('%')) return null;
  const max = family === 4 ? 32 : 128;
  let len = max;
  if (slash !== -1) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    len = Number(p);
    if (len > max) return null;
  }
  return { cidr: `${addr.toLowerCase()}/${len}`, family };
}

/** "9100" or "9100-9110" → [from, to], or null. */
export function parsePorts(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(v);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  if (a < 1 || b > 65535 || a > b) return null;
  return [a, b];
}

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cidrList(v, path) {
  return list(v, path).map((c, i) => {
    const p = parseCidr(c);
    if (!p) throw new ValidationError(`${path}[${i}]`, 'is not an IP address or CIDR prefix');
    return p.cidr;
  });
}

/** Validates and normalises a firewall config (see docs/API_CONTRACT_SYSTEM.md). Throws ValidationError. */
export function validateFirewallConfig(c) {
  onlyKeys(c, ['enabled', 'ssh', 'web', 'ingest', 'webrtc', 'icmp', 'trusted', 'blocked', 'rules'], '');
  onlyKeys(c.ssh, ['sources', 'bruteForceProtection'], 'ssh');
  onlyKeys(c.web, ['sources'], 'web');
  onlyKeys(c.ingest, ['rtmp', 'srt'], 'ingest');
  onlyKeys(c.webrtc, ['open'], 'webrtc');
  const mode = (v, p) => { if (v !== 'any' && v !== 'trusted') throw new ValidationError(p, 'must be any or trusted'); return v; };
  return {
    enabled: c.enabled === undefined ? false : bool(c.enabled, 'enabled'),
    ssh: { sources: cidrList(c.ssh.sources, 'ssh.sources'), bruteForceProtection: bool(c.ssh.bruteForceProtection, 'ssh.bruteForceProtection') },
    web: { sources: cidrList(c.web.sources, 'web.sources') },
    ingest: { rtmp: mode(c.ingest.rtmp, 'ingest.rtmp'), srt: mode(c.ingest.srt, 'ingest.srt') },
    webrtc: { open: bool(c.webrtc.open, 'webrtc.open') },
    icmp: bool(c.icmp, 'icmp'),
    trusted: list(c.trusted, 'trusted').map((t, i) => {
      const p = `trusted[${i}]`;
      onlyKeys(t, ['id', 'name', 'cidr', 'note'], p);
      const cidr = parseCidr(t.cidr);
      if (!cidr) throw new ValidationError(`${p}.cidr`, 'is not an IP address or CIDR prefix');
      return { id: str(t.id, `${p}.id`, 36, uuidRe), name: str(t.name, `${p}.name`, 64), cidr: cidr.cidr, note: str(t.note ?? '', `${p}.note`, 200) };
    }),
    blocked: list(c.blocked, 'blocked').map((t, i) => {
      const p = `blocked[${i}]`;
      onlyKeys(t, ['id', 'cidr', 'note'], p);
      const cidr = parseCidr(t.cidr);
      if (!cidr) throw new ValidationError(`${p}.cidr`, 'is not an IP address or CIDR prefix');
      return { id: str(t.id, `${p}.id`, 36, uuidRe), cidr: cidr.cidr, note: str(t.note ?? '', `${p}.note`, 200) };
    }),
    rules: list(c.rules, 'rules').map((r, i) => {
      const p = `rules[${i}]`;
      onlyKeys(r, ['id', 'name', 'action', 'protocol', 'ports', 'sources', 'enabled'], p);
      if (!['allow', 'deny'].includes(r.action)) throw new ValidationError(`${p}.action`, 'must be allow or deny');
      if (!['tcp', 'udp', 'both'].includes(r.protocol)) throw new ValidationError(`${p}.protocol`, 'must be tcp, udp or both');
      if (!parsePorts(r.ports)) throw new ValidationError(`${p}.ports`, 'must be a port or a range a-b (1-65535)');
      return {
        id: str(r.id, `${p}.id`, 36, uuidRe), name: str(r.name, `${p}.name`, 64), action: r.action, protocol: r.protocol,
        ports: r.ports, sources: cidrList(r.sources, `${p}.sources`), enabled: bool(r.enabled, `${p}.enabled`),
      };
    }),
  };
}

/** Ports that a deny rule may not cover. */
export function reservedPortConflict(rule, ports) {
  const range = parsePorts(rule.ports);
  if (!range || rule.action !== 'deny') return null;
  const used = [
    ...ports.ssh.map((p) => ['tcp', p]), ['tcp', ports.http], ['tcp', ports.https],
    ['tcp', ports.rtmp], ['udp', ports.srt], ['udp', ports.webrtc], ['tcp', ports.webrtc],
  ];
  for (const [proto, port] of used) {
    if ((rule.protocol === 'both' || rule.protocol === proto) && port >= range[0] && port <= range[1]) return port;
  }
  return null;
}

/**
 * Parses and validates a request file's text. Returns { id, action, requestedBy, requestedAt, params }.
 * `params` is normalised per action; anything unknown is refused.
 */
export function parseRequest(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new ValidationError('', 'too large');
  let r;
  try { r = JSON.parse(text); } catch { throw new ValidationError('', 'not valid JSON'); }
  onlyKeys(r, ['id', 'action', 'requestedBy', 'requestedAt', 'params'], '');
  const id = str(r.id, 'id', 36, uuidRe);
  if (!ACTIONS.includes(r.action)) throw new ValidationError('action', 'unknown action');
  const requestedBy = str(r.requestedBy ?? '', 'requestedBy', 254, /^[A-Za-z0-9@._+-]*$/);
  const requestedAt = str(r.requestedAt ?? '', 'requestedAt', 40, /^[0-9T:.Z+-]*$/);
  const params = validateParams(r.action, r.params ?? {});
  return { id, action: r.action, requestedBy, requestedAt, params };
}

export function validateParams(action, p) {
  switch (action) {
    case 'os-check': case 'reboot': case 'security-scan': case 'firewall-confirm': case 'firewall-disable':
      onlyKeys(p, [], 'params');
      return {};
    case 'os-upgrade':
      onlyKeys(p, ['securityOnly'], 'params');
      return { securityOnly: p.securityOnly === undefined ? false : bool(p.securityOnly, 'params.securityOnly') };
    case 'upgrade-all':
      onlyKeys(p, ['channel'], 'params');
      if (p.channel !== 'production' && p.channel !== 'test') throw new ValidationError('params.channel', 'must be production or test');
      return { channel: p.channel };
    case 'auto-updates': {
      onlyKeys(p, ['enabled', 'securityOnly', 'rebootTime'], 'params');
      const rebootTime = p.rebootTime ?? null;
      if (rebootTime !== null && !(typeof rebootTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(rebootTime))) {
        throw new ValidationError('params.rebootTime', 'must be HH:MM or null');
      }
      return { enabled: bool(p.enabled, 'params.enabled'), securityOnly: bool(p.securityOnly, 'params.securityOnly'), rebootTime };
    }
    case 'firewall-apply':
      onlyKeys(p, ['config', 'noRollback'], 'params');
      return {
        config: validateFirewallConfig(p.config),
        noRollback: p.noRollback === undefined ? false : bool(p.noRollback, 'params.noRollback'),
      };
    default:
      throw new ValidationError('action', 'unknown action');
  }
}
