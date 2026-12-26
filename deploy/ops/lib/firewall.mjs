// nftables ruleset for the Restream firewall: one table, `inet restream`, input chain with policy drop.
import { createHash } from 'node:crypto';
import { parseCidr, parsePorts } from './validate.mjs';

export const TABLE = 'restream';

/** JSON with object keys sorted at every level, so equal configs give equal hashes. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** sha256 of the canonical JSON of a config, without `enabled` (on/off is shown separately). */
export function configHash(config) {
  const { enabled: _enabled, ...rest } = config;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/** Splits CIDR strings into IPv4 and IPv6 lists (invalid entries are dropped; validation happens before). */
export function splitFamilies(cidrs) {
  const v4 = []; const v6 = [];
  for (const c of cidrs) {
    const p = parseCidr(c);
    if (!p) continue;
    // nft wants the host bits of a prefix cleared only with flags interval + auto-merge; it masks them itself.
    (p.family === 4 ? v4 : v6).push(p.cidr.endsWith('/32') && p.family === 4 ? p.cidr.slice(0, -3)
      : p.cidr.endsWith('/128') && p.family === 6 ? p.cidr.slice(0, -4) : p.cidr);
  }
  return { v4, v6 };
}

const portExpr = (ports) => (ports.length === 1 ? String(ports[0]) : `{ ${ports.join(', ')} }`);

/**
 * Builds the complete nft script. `ports`: { ssh: number[], http, https, rtmp, srt, webrtc }.
 * The script replaces the table atomically (nft -f runs it as one transaction) and never touches other tables.
 */
export function generateRuleset(config, ports) {
  const sets = [];
  const rules = [];
  const named = new Map();

  /** Declares a named interval set per family for a list; returns { v4: name|null, v6: name|null }. */
  function set(base, cidrs) {
    const { v4, v6 } = splitFamilies(cidrs);
    const out = { v4: null, v6: null, empty: v4.length === 0 && v6.length === 0 };
    for (const [fam, items, type] of [['v4', v4, 'ipv4_addr'], ['v6', v6, 'ipv6_addr']]) {
      if (!items.length) continue;
      const name = `${base}_${fam}`;
      sets.push(`  set ${name} {\n    type ${type}\n    flags interval\n    auto-merge\n    elements = { ${items.join(', ')} }\n  }`);
      out[fam] = name;
    }
    named.set(base, out);
    return out;
  }

  /** Emits `match accept` for sources (any when the list is empty). `anyWhenEmpty: false` → nothing when empty. */
  function fromSources(base, cidrs, match, verdict = 'accept', anyWhenEmpty = true) {
    if (!cidrs.length) {
      if (anyWhenEmpty) rules.push(`    ${match} ${verdict}`);
      return;
    }
    const s = set(base, cidrs);
    if (s.v4) rules.push(`    ip saddr @${s.v4} ${match} ${verdict}`);
    if (s.v6) rules.push(`    ip6 saddr @${s.v6} ${match} ${verdict}`);
  }

  const blocked = config.blocked.map((b) => b.cidr);
  const trusted = config.trusted.map((t) => t.cidr);

  rules.push('    iif "lo" accept');
  // Blocked addresses first: also cuts connections that were already open.
  if (blocked.length) {
    const s = set('blocked', blocked);
    if (s.v4) rules.push(`    ip saddr @${s.v4} counter drop`);
    if (s.v6) rules.push(`    ip6 saddr @${s.v6} counter drop`);
  }
  rules.push('    ct state established,related accept');
  rules.push('    ct state invalid drop');

  // IPv6 does not work without neighbour discovery, and path MTU discovery needs "packet too big": always allowed.
  rules.push('    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert, nd-router-solicit, packet-too-big } accept');
  rules.push('    ip6 saddr fe80::/10 udp sport 547 udp dport 546 accept');
  if (config.icmp) {
    rules.push('    icmp type { echo-request, destination-unreachable, time-exceeded, parameter-problem } limit rate 20/second accept');
    rules.push('    icmpv6 type { echo-request, destination-unreachable, time-exceeded, parameter-problem, mld-listener-query } limit rate 20/second accept');
  }

  // Custom deny rules before anything is accepted (they cannot target the system's own ports).
  const custom = config.rules.filter((r) => r.enabled);
  const protoMatch = (r, range) => {
    const p = range[0] === range[1] ? String(range[0]) : `${range[0]}-${range[1]}`;
    return r.protocol === 'both' ? `meta l4proto { tcp, udp } th dport ${p}` : `${r.protocol} dport ${p}`;
  };
  custom.forEach((r, i) => {
    if (r.action !== 'deny') return;
    fromSources(`rule${i}`, r.sources, `${protoMatch(r, parsePorts(r.ports))} counter`, 'drop');
  });

  // SSH: optional brute-force limit (new connections per source address), then the allowed sources.
  const ssh = portExpr(ports.ssh);
  if (config.ssh.bruteForceProtection) {
    sets.push('  set ssh_flood_v4 {\n    type ipv4_addr\n    size 65535\n    flags dynamic,timeout\n    timeout 1m\n  }');
    sets.push('  set ssh_flood_v6 {\n    type ipv6_addr\n    size 65535\n    flags dynamic,timeout\n    timeout 1m\n  }');
    rules.push(`    tcp dport ${ssh} ct state new update @ssh_flood_v4 { ip saddr limit rate over 10/minute burst 5 packets } counter drop`);
    rules.push(`    tcp dport ${ssh} ct state new update @ssh_flood_v6 { ip6 saddr limit rate over 10/minute burst 5 packets } counter drop`);
  }
  fromSources('ssh', config.ssh.sources, `tcp dport ${ssh}`);

  // Web console and playback (80 for Let's Encrypt and the redirect, 443).
  fromSources('web', config.web.sources, `tcp dport { ${ports.http}, ${ports.https} }`);

  // Ingest: from anywhere, or only from trusted sources (nothing when the trusted list is empty).
  const trustedSet = trusted.length ? set('trusted', trusted) : null;
  for (const [mode, match] of [[config.ingest.rtmp, `tcp dport ${ports.rtmp}`], [config.ingest.srt, `udp dport ${ports.srt}`]]) {
    if (mode === 'any') rules.push(`    ${match} accept`);
    else if (trustedSet) {
      if (trustedSet.v4) rules.push(`    ip saddr @${trustedSet.v4} ${match} accept`);
      if (trustedSet.v6) rules.push(`    ip6 saddr @${trustedSet.v6} ${match} accept`);
    }
  }

  // WebRTC media for viewers (UDP, TCP as fallback).
  if (config.webrtc.open) rules.push(`    meta l4proto { tcp, udp } th dport ${ports.webrtc} accept`);

  custom.forEach((r, i) => {
    if (r.action !== 'allow') return;
    fromSources(`rule${i}`, r.sources, protoMatch(r, parsePorts(r.ports)));
  });

  rules.push('    counter name "dropped" drop');

  return [
    '#!/usr/sbin/nft -f',
    '# Restream firewall. Generated by restream-ops from the settings in the web console; do not edit.',
    `table inet ${TABLE}`,
    `delete table inet ${TABLE}`,
    `table inet ${TABLE} {`,
    '  counter dropped {\n  }',
    ...sets,
    '  chain input {',
    '    type filter hook input priority filter; policy drop;',
    ...rules,
    '  }',
    '}',
    '',
  ].join('\n');
}

/** Script that removes the Restream table (and is harmless when it does not exist). */
export function deleteScript() {
  return `table inet ${TABLE}\ndelete table inet ${TABLE}\n`;
}
