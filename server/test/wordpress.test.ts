import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Client, addUser, loginWithEnrolment, setup } from './helpers.js';
import { createZip } from '../src/lib/zip.js';
import { pluginVersion } from '../src/routes/wordpress.js';

/** Reads a zip with the central directory, independent of our writer. */
function readZip(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nameLen + extra + comment;
  }
  return files;
}

describe('zip writer', () => {
  it('writes archives that unzip reads', () => {
    const big = Buffer.from('restream '.repeat(1000));
    const zip = createZip([{ name: 'a/b.txt', data: big }, { name: 'a/empty', data: Buffer.alloc(0) }, { name: 'a/ü.txt', data: Buffer.from([1, 2, 3]) }]);
    const files = readZip(zip);
    expect(files.get('a/b.txt')!.equals(big)).toBe(true);
    expect(files.get('a/empty')!.length).toBe(0);
    expect([...files.get('a/ü.txt')!]).toEqual([1, 2, 3]);
    // The system unzip (as WordPress's ZipArchive would) accepts it and finds no CRC errors.
    const dir = mkdtempSync(path.join(tmpdir(), 'zip-'));
    writeFileSync(path.join(dir, 't.zip'), zip);
    try {
      expect(execFileSync('unzip', ['-t', path.join(dir, 't.zip')]).toString()).toContain('No errors detected');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  });
});

describe('WordPress plugin and stream status', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let op: Client;
  let admin: Client;
  let streamId = '';
  let pid = '';

  beforeAll(async () => {
    ctx = await setup();
    await addUser(ctx.sql, 'admin@example.com', 'correct horse battery', 'admin');
    await addUser(ctx.sql, 'op@example.com', 'correct horse battery', 'operator');
    admin = new Client(ctx.app); op = new Client(ctx.app);
    await loginWithEnrolment(admin, 'admin@example.com', 'correct horse battery');
    await loginWithEnrolment(op, 'op@example.com', 'correct horse battery');
    await admin.req('PUT', '/api/settings', { publicUrl: 'https://stream.example.com/' });
    streamId = (await op.post('/api/streams', { name: 'Kerkdienst' })).json().id;
    pid = (await op.get('/api/streams')).json().streams[0].playbackId;
  });
  afterAll(async () => { await ctx.app.close(); await ctx.sql.end(); });

  const get = (url: string, headers: Record<string, string> = {}) => ctx.app.inject({ method: 'GET', url, headers });

  it('tells anyone whether a stream is live, with CORS and a short cache', async () => {
    const off = await get(`/embed/${pid}/status`, { origin: 'https://www.kerk.nl' });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toEqual({ live: false, since: null, title: 'Kerkdienst' });
    expect(off.headers['access-control-allow-origin']).toBe('*');
    expect(off.headers['cache-control']).toBe('public, max-age=5');
    expect(off.headers['set-cookie']).toBeUndefined();

    const since = new Date().toISOString();
    const ingest = (ctx.app.media as unknown as { ingest: Map<string, unknown> }).ingest;
    ingest.set(streamId, { online: true, since, protocol: 'rtmp', video: null, audio: null, bitrateKbps: 4000, readers: 0 });
    try {
      expect((await get(`/embed/${pid}/status`)).json()).toEqual({ live: true, since, title: 'Kerkdienst' });
    } finally {
      ingest.delete(streamId);
    }

    expect((await get('/embed/zzzzzzzzzzzz/status')).statusCode).toBe(404);
    expect((await get('/embed/NOT-VALID/status')).statusCode).toBe(404);
  });

  it('answers for domain-limited streams, but needs the token when the stream requires one', async () => {
    await op.req('PATCH', `/api/streams/${streamId}`, { allowedDomains: ['www.kerk.nl'] });
    await new Promise((r) => setTimeout(r, 5100)); // playback cache
    expect((await get(`/embed/${pid}/status`)).statusCode).toBe(200);

    await op.req('PATCH', `/api/streams/${streamId}`, { requireToken: true });
    await new Promise((r) => setTimeout(r, 5100));
    expect((await get(`/embed/${pid}/status`)).statusCode).toBe(403);
    const { token } = (await op.post(`/api/streams/${streamId}/playback-token`, { days: null })).json();
    const ok = await get(`/embed/${pid}/status?token=${token}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().live).toBe(false);
    expect((await get(`/embed/${pid}/status?token=0.AAAAAAAAAAAAAAAAAAAAAA`)).statusCode).toBe(403);
    await op.req('PATCH', `/api/streams/${streamId}`, { requireToken: false, allowedDomains: [] });
  }, 15_000);

  it('serves the plugin with this Restream filled in, and update info with a matching checksum', async () => {
    const version = pluginVersion();
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    const res = await get('/wordpress/restream-live.zip');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toContain('restream-live.zip');
    const files = readZip(res.rawPayload);
    expect(files.has('restream-live/restream-live.php')).toBe(true);
    expect(files.has('restream-live/blocks/live/block.json')).toBe(true);
    expect(files.has('restream-live/languages/restream-live-nl_NL.mo')).toBe(true);
    expect([...files.keys()].every((n) => n.startsWith('restream-live/') && !n.includes('..'))).toBe(true);
    expect(JSON.parse(files.get('restream-live/restream-defaults.json')!.toString())).toEqual({ url: 'https://stream.example.com' });
    // The version in the header and in the constant must not drift apart.
    const main = files.get('restream-live/restream-live.php')!.toString();
    expect(main).toContain(`define( 'RESTREAM_LIVE_VERSION', '${version}' );`);
    expect(files.get('restream-live/readme.txt')!.toString()).toContain(`Stable tag: ${version}`);

    const info = await get('/wordpress/restream-live.json');
    expect(info.statusCode).toBe(200);
    const j = info.json();
    expect(j).toMatchObject({ slug: 'restream-live', version, download_url: 'https://stream.example.com/wordpress/restream-live.zip' });
    // Same bytes every time, so the checksum the plugin verifies matches the download.
    expect(j.sha256).toBe(createHash('sha256').update(res.rawPayload).digest('hex'));
    expect((await get('/wordpress/restream-live.zip')).rawPayload.equals(res.rawPayload)).toBe(true);
  });

  it('never puts a forged Host header into the download', async () => {
    await admin.req('PUT', '/api/settings', { publicUrl: '' });
    const bad = await ctx.app.inject({ method: 'GET', url: '/wordpress/restream-live.zip', headers: { host: 'evil.io/"><script>' } });
    const files = readZip(bad.rawPayload);
    expect(JSON.parse(files.get('restream-live/restream-defaults.json')!.toString())).toEqual({ url: '' });
    const good = await ctx.app.inject({ method: 'GET', url: '/wordpress/restream-live.zip', headers: { host: 'live.kerk.nl' } });
    expect(JSON.parse(readZip(good.rawPayload).get('restream-live/restream-defaults.json')!.toString())).toEqual({ url: 'http://live.kerk.nl' });
    await admin.req('PUT', '/api/settings', { publicUrl: 'https://stream.example.com' });
  });

  it('ships a Dutch translation for every string of the plugin', () => {
    execFileSync(process.execPath, [path.resolve(__dirname, '../../wordpress/tools/i18n.mjs'), '--check']);
    expect(readFileSync(path.resolve(__dirname, '../../wordpress/restream-live/languages/restream-live-nl_NL.po'), 'utf8')).toContain('Language: nl_NL');
  });
});
