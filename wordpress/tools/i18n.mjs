#!/usr/bin/env node
// Translations of the WordPress plugin, without wp-cli or gettext:
//   node wordpress/tools/i18n.mjs          writes languages/restream-live.pot, and .mo + .l10n.php for every .po
//   node wordpress/tools/i18n.mjs --check  fails when a string has no Dutch translation or the files are stale
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'restream-live');
const lang = path.join(root, 'languages');
const domain = 'restream-live';
const check = process.argv.includes('--check');

function phpFiles(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === 'languages' ? [] : phpFiles(p);
    return n.endsWith('.php') ? [p] : [];
  });
}

/** Unescapes a single-quoted PHP string. */
const unq = (s) => s.replace(/\\(['\\])/g, '$1');

export function extract() {
  const found = new Map();
  const re = /\b(?:__|_e|esc_html__|esc_html_e|esc_attr__|esc_attr_e)\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*'([a-z-]+)'\s*\)/g;
  for (const file of phpFiles(root).sort()) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(re)) {
      if (m[2] !== domain) continue;
      const id = unq(m[1]);
      const line = src.slice(0, m.index).split('\n').length;
      const ref = `${path.relative(root, file)}:${line}`;
      found.set(id, [...(found.get(id) ?? []), ref]);
    }
  }
  // The plugin header (shown on the Plugins screen) is translated by WordPress too.
  const main = readFileSync(path.join(root, `${domain}.php`), 'utf8');
  for (const key of ['Plugin Name', 'Description']) {
    const m = new RegExp(`^\\s*\\*\\s*${key}:\\s*(.+?)\\s*$`, 'm').exec(main);
    if (m) found.set(m[1], [...(found.get(m[1]) ?? []), `${domain}.php`]);
  }
  return found;
}

const poEsc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export function parsePo(text) {
  const out = new Map();
  const blocks = text.split(/\n\s*\n/);
  for (const b of blocks) {
    const get = (key) => {
      const m = new RegExp(`^${key} ((?:"(?:[^"\\\\]|\\\\.)*"\\s*)+)`, 'm').exec(b);
      if (!m) return null;
      return [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => JSON.parse(`"${x[1]}"`)).join('');
    };
    const id = get('msgid');
    const str = get('msgstr');
    if (id !== null && str !== null) out.set(id, str);
  }
  return out;
}

function pot(strings) {
  let s = `# Restream Live\nmsgid ""\nmsgstr ""\n"Content-Type: text/plain; charset=UTF-8\\n"\n"X-Domain: ${domain}\\n"\n`;
  for (const [id, refs] of strings) s += `\n#: ${refs.join(' ')}\nmsgid "${poEsc(id)}"\nmsgstr ""\n`;
  return s;
}

/** GNU .mo (little endian), entries sorted by msgid. */
function mo(entries) {
  const list = [...entries].sort(([a], [b]) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
  const ids = list.map(([k]) => Buffer.from(k));
  const strs = list.map(([, v]) => Buffer.from(v));
  const n = list.length;
  const headerSize = 28;
  const tableO = headerSize;
  const tableT = tableO + n * 8;
  let offset = tableT + n * 8;
  const head = Buffer.alloc(headerSize + n * 16);
  head.writeUInt32LE(0x950412de, 0);
  head.writeUInt32LE(0, 4);
  head.writeUInt32LE(n, 8);
  head.writeUInt32LE(tableO, 12);
  head.writeUInt32LE(tableT, 16);
  const data = [];
  ids.forEach((b, i) => { head.writeUInt32LE(b.length, tableO + i * 8); head.writeUInt32LE(offset, tableO + i * 8 + 4); data.push(b, Buffer.alloc(1)); offset += b.length + 1; });
  strs.forEach((b, i) => { head.writeUInt32LE(b.length, tableT + i * 8); head.writeUInt32LE(offset, tableT + i * 8 + 4); data.push(b, Buffer.alloc(1)); offset += b.length + 1; });
  return Buffer.concat([head, ...data]);
}

const phpStr = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** WordPress 6.5+ PHP translation file. */
function l10n(entries, locale) {
  const msgs = [...entries].filter(([k]) => k !== '').map(([k, v]) => `${phpStr(k)}=>${phpStr(v)}`).join(',');
  return `<?php\nreturn ['domain'=>'${domain}','plural-forms'=>'nplurals=2; plural=(n != 1);','language'=>'${locale}','messages'=>[${msgs}]];\n`;
}

const strings = extract();
let failed = false;
const write = (file, content) => {
  const p = path.join(lang, file);
  const same = existsSync(p) && Buffer.compare(readFileSync(p), Buffer.from(content)) === 0;
  if (same) return;
  if (check) { console.error(`stale: languages/${file} (run node wordpress/tools/i18n.mjs)`); failed = true; return; }
  writeFileSync(p, content);
};
write(`${domain}.pot`, pot(strings));
for (const f of readdirSync(lang).filter((n) => n.endsWith('.po'))) {
  const locale = f.slice(domain.length + 1, -3);
  const po = parsePo(readFileSync(path.join(lang, f), 'utf8'));
  const entries = new Map([['', 'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2; plural=(n != 1);\n']]);
  for (const id of strings.keys()) {
    const tr = po.get(id);
    if (!tr) { console.error(`${f}: no translation for "${id}"`); failed = true; continue; }
    entries.set(id, tr);
  }
  for (const id of po.keys()) if (id && !strings.has(id)) console.warn(`${f}: unused "${id}"`);
  write(f.replace(/\.po$/, '.mo'), mo(entries));
  write(f.replace(/\.po$/, '.l10n.php'), l10n(entries, locale));
}
if (failed) process.exit(1);
console.log(`${strings.size} strings`);
