// Parsers for apt and debsecan output, and the unattended-upgrades drop-in. Pure functions (tested in server/test).

const isSecurity = (origin) => /security/i.test(origin);

/**
 * `apt-get -s full-upgrade` (simulation). Lines look like:
 *   Inst openssl [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
 *   Inst linux-image-6.12.57+deb13-amd64 (6.12.57-1 Debian:13.2/stable [amd64])      (new package)
 * Returns [{ name, current, candidate, security, origin }], one per package.
 */
export function parseAptSimulate(text) {
  const out = new Map();
  for (const line of String(text).split('\n')) {
    const m = /^Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) ([^[)]*?)(?: \[[^\]]+\])?\)/.exec(line.trim());
    if (!m) continue;
    const [, name, current, candidate, originRaw] = m;
    // "Debian-Security:13/stable-security, Debian:13/stable" → first origin label; security if any is a security one.
    const origins = originRaw.split(',').map((o) => o.trim()).filter(Boolean);
    const origin = (origins[0] ?? '').split(':')[0];
    out.set(name, { name, current: current ?? null, candidate, security: origins.some(isSecurity), origin });
  }
  return [...out.values()].sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
}

/**
 * `apt list --upgradable` (fallback). Lines look like:
 *   openssl/stable-security 3.5.1-1+deb13u1 amd64 [upgradable from: 3.5.1-1]
 */
export function parseAptListUpgradable(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /^([^/\s]+)\/(\S+) (\S+) \S+ \[upgradable from: ([^\]]+)\]/.exec(line.trim());
    if (!m) continue;
    const [, name, suites, candidate, current] = m;
    out.push({ name, current, candidate, security: isSecurity(suites), origin: suites.split(',')[0] });
  }
  return out.sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
}

/** /etc/os-release → object (quotes removed). */
export function parseOsRelease(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  return out;
}

const severityRank = { high: 0, medium: 1, low: 2, unknown: 3 };

/**
 * debsecan's default ("summary") format, one line per vulnerability and binary package:
 *   CVE-2025-1234 libssl3t64 (fixed, remotely exploitable, high urgency)
 *   CVE-2024-5678 libc6 (low urgency)
 *   TEMP-0000000-1A2B3C bash
 * Returns { total, fixable, items: [{ cve, package, fixed, severity, remote }] }, sorted fixable first, then by severity.
 * `total`/`fixable` count distinct CVE ids.
 */
export function parseDebsecan(text) {
  const items = [];
  const seen = new Set();
  for (const line of String(text).split('\n')) {
    const m = /^((?:CVE-\d{4}-\d{4,}|TEMP-\d+-[0-9A-F]+|DSA-\d+-\d+|DLA-\d+-\d+))\s+(\S+)(?:\s+\(([^)]*)\))?\s*$/.exec(line.trim());
    if (!m) continue;
    const [, cve, pkg, notesRaw = ''] = m;
    const key = `${cve} ${pkg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const notes = notesRaw.split(',').map((n) => n.trim().toLowerCase());
    const urgency = notes.find((n) => n.endsWith(' urgency'))?.replace(' urgency', '').replace('**', '') ?? '';
    const severity = urgency === 'high' ? 'high' : urgency === 'medium' ? 'medium'
      : urgency === 'low' || urgency === 'unimportant' ? 'low' : 'unknown';
    items.push({ cve, package: pkg, fixed: notes.includes('fixed'), severity, remote: notes.includes('remotely exploitable') });
  }
  items.sort((a, b) => Number(b.fixed) - Number(a.fixed) || severityRank[a.severity] - severityRank[b.severity] || a.cve.localeCompare(b.cve));
  const cves = new Set(items.map((i) => i.cve));
  const fixable = new Set(items.filter((i) => i.fixed).map((i) => i.cve));
  return { total: cves.size, fixable: fixable.size, items };
}

const kernelPackage = (name) => /^linux-(image|headers|modules|signed-image)(-|$)/.test(name);

/**
 * Whether a reboot is needed. In a container the kernel belongs to the host: kernel packages listed in
 * /run/reboot-required.pkgs do not count there. Without a package list the flag file decides.
 */
export function rebootNeeded({ flag, packages, container }) {
  if (!container) return { rebootRequired: flag, rebootPackages: packages };
  const others = packages.filter((p) => !kernelPackage(p));
  return { rebootRequired: flag && (packages.length === 0 || others.length > 0), rebootPackages: others };
}

export const UNATTENDED_FILE = '/etc/apt/apt.conf.d/52restream-unattended';

/**
 * apt.conf drop-in for unattended-upgrades. 52 sorts after Debian's 20auto-upgrades and 50unattended-upgrades,
 * so its values win; `#clear` replaces the origins list instead of adding to it.
 */
export function unattendedConfig({ enabled, securityOnly, rebootTime }) {
  const origins = [
    '"origin=Debian,codename=${distro_codename},label=Debian-Security";',
    '"origin=Debian,codename=${distro_codename}-security,label=Debian-Security";',
  ];
  if (!securityOnly) {
    origins.push('"origin=Debian,codename=${distro_codename},label=Debian";');
    origins.push('"origin=Debian,codename=${distro_codename}-updates,label=Debian";');
  }
  return [
    '// Managed by Restream (Updates > System in the web console). Changes here are overwritten.',
    `// restream: ${JSON.stringify({ enabled, securityOnly, rebootTime })}`,
    'APT::Periodic::Update-Package-Lists "1";',
    `APT::Periodic::Unattended-Upgrade "${enabled ? 1 : 0}";`,
    '#clear Unattended-Upgrade::Origins-Pattern;',
    'Unattended-Upgrade::Origins-Pattern {',
    ...origins.map((o) => `  ${o}`),
    '};',
    // Keep changed config files, as the manual upgrade does.
    'Dpkg::Options { "--force-confdef"; "--force-confold"; };',
    `Unattended-Upgrade::Automatic-Reboot "${rebootTime ? 'true' : 'false'}";`,
    ...(rebootTime ? [`Unattended-Upgrade::Automatic-Reboot-Time "${rebootTime}";`] : []),
    '',
  ].join('\n');
}

/** Reads the settings back from the drop-in; null when the file is not ours or missing. */
export function parseUnattendedConfig(text) {
  const m = /^\/\/ restream: (\{.*\})$/m.exec(String(text ?? ''));
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    return { enabled: !!v.enabled, securityOnly: !!v.securityOnly, rebootTime: typeof v.rebootTime === 'string' ? v.rebootTime : null };
  } catch { return null; }
}

/** Version from a tool's output: first match of a dotted number (optionally with a leading v). */
export function firstVersion(text, re = /v?\d+\.\d+(?:\.\d+)?/) {
  return String(text ?? '').match(re)?.[0] ?? null;
}
