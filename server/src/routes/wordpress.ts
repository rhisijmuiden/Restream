import type { FastifyInstance, FastifyRequest } from 'fastify';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import { appDir } from '../config.js';
import { getSettings } from '../lib/settings.js';
import { createZip, type ZipEntry } from '../lib/zip.js';

export const pluginSlug = 'restream-live';
export const pluginDir = () => process.env.WORDPRESS_PLUGIN_DIR ?? path.join(appDir, 'wordpress', pluginSlug);

/** Files of the plugin, relative to its folder; skips dot files. */
function listFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(dir, rel)).sort()) {
    if (name.startsWith('.')) continue;
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(path.join(dir, r)).isDirectory()) out.push(...listFiles(dir, r));
    else out.push(r);
  }
  return out;
}

/** Version from the plugin header ("Version: 1.0.0"). */
export function pluginVersion(dir = pluginDir()): string | null {
  const main = path.join(dir, `${pluginSlug}.php`);
  if (!existsSync(main)) return null;
  return /^\s*\*\s*Version:\s*([0-9][0-9A-Za-z.+-]*)\s*$/m.exec(readFileSync(main, 'utf8'))?.[1] ?? null;
}

/**
 * Address of this Restream as the outside world sees it. The configured public URL wins; without one the
 * Host header is used, but only when it is a plain host name, so a forged header cannot put an arbitrary
 * URL into the download.
 */
async function publicBase(sql: Sql, req: FastifyRequest): Promise<string> {
  const s = await getSettings(sql);
  if (s.publicUrl) return s.publicUrl.replace(/\/+$/, '');
  const host = String(req.headers.host ?? '');
  if (!/^[a-z0-9.-]{1,253}(:\d{1,5})?$/i.test(host)) return '';
  return `${req.protocol}://${host}`;
}

/** Built zips per address (a handful at most: one public URL, or a few host names without one). */
const cached = new Map<string, { key: string; zip: Buffer }>();

/** The plugin as a zip with this Restream's address filled in, so it works right after activating. */
export function buildPluginZip(baseUrl: string, dir = pluginDir()): Buffer {
  const files = listFiles(dir);
  const newest = Math.max(...files.map((f) => statSync(path.join(dir, f)).mtimeMs));
  const key = `${dir}|${baseUrl}|${newest}`;
  const hit = cached.get(baseUrl);
  if (hit?.key === key) return hit.zip;
  const entries: ZipEntry[] = [];
  // File dates come from the files, so the same plugin gives the same bytes (and checksum) every time.
  for (const f of files) {
    const file = path.join(dir, f);
    entries.push({ name: `${pluginSlug}/${f}`, data: readFileSync(file), mtime: statSync(file).mtime });
  }
  entries.push({ name: `${pluginSlug}/restream-defaults.json`, data: Buffer.from(`${JSON.stringify({ url: baseUrl }, null, 2)}\n`), mtime: new Date(newest) });
  const zip = createZip(entries);
  if (cached.size >= 8) cached.clear();
  cached.set(baseUrl, { key, zip });
  return zip;
}

/**
 * The WordPress plugin: /wordpress/restream-live.zip (download, also used by WordPress to update it) and
 * /wordpress/restream-live.json (update information that the plugin checks). Public on purpose: the plugin
 * holds no secrets, only this Restream's address.
 */
export async function wordpressRoutes(app: FastifyInstance, { sql }: { sql: Sql }) {
  const limited = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  app.get(`/wordpress/${pluginSlug}.zip`, limited, async (req, reply) => {
    if (!pluginVersion()) return reply.status(404).send({ error: 'not_found' });
    const zip = buildPluginZip(await publicBase(sql, req));
    return reply
      .header('content-type', 'application/zip')
      .header('content-disposition', `attachment; filename="${pluginSlug}.zip"`)
      .header('cache-control', 'no-store')
      .send(zip);
  });

  app.get(`/wordpress/${pluginSlug}.json`, limited, async (req, reply) => {
    const version = pluginVersion();
    if (!version) return reply.status(404).send({ error: 'not_found' });
    const base = await publicBase(sql, req);
    const s = await getSettings(sql);
    return reply.header('cache-control', 'no-store').send({
      name: 'Restream Live',
      slug: pluginSlug,
      version,
      requires: '6.5',
      requires_php: '7.4',
      tested: '6.9',
      author: s.instanceName || 'Restream',
      homepage: base,
      download_url: `${base}/wordpress/${pluginSlug}.zip`,
      // The plugin checks the download against this before WordPress installs it.
      sha256: createHash('sha256').update(buildPluginZip(base)).digest('hex'),
    });
  });
}
