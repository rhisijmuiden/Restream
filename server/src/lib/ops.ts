import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

/** Actions of the root helper (deploy/ops/restream-ops.mjs). It validates every request itself. */
export type OpsAction =
  | 'os-check' | 'os-upgrade' | 'reboot' | 'auto-updates' | 'security-scan'
  | 'firewall-apply' | 'firewall-confirm' | 'firewall-disable' | 'upgrade-all';

export interface OpsStatus {
  id?: string | null;
  action?: OpsAction | null;
  state: 'idle' | 'queued' | 'running' | 'success' | 'failed';
  step?: string;
  startedAt?: string;
  finishedAt?: string | null;
  message?: string;
}

const requestFile = () => path.join(config.opsRequestDir, 'request.json');

/** Parsed JSON file from the helper's status directory, or null. */
export function readOpsJson<T = Record<string, unknown>>(name: string): T | null {
  try {
    const f = path.join(config.opsStatusDir, name);
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as T : null;
  } catch { return null; }
}

export function readOpsStatus(): OpsStatus {
  let status: OpsStatus = readOpsJson<OpsStatus>('status.json') ?? { state: 'idle' };
  const queued = readQueued();
  if (queued && status.state !== 'running') status = { id: queued.id, action: queued.action, state: 'queued', startedAt: queued.requestedAt };
  return status;
}

function readQueued(): { id: string; action: OpsAction; requestedAt?: string } | null {
  try {
    if (!existsSync(requestFile())) return null;
    const r = JSON.parse(readFileSync(requestFile(), 'utf8'));
    return { id: String(r.id ?? ''), action: r.action as OpsAction, requestedAt: typeof r.requestedAt === 'string' ? r.requestedAt : undefined };
  } catch { return { id: '', action: 'os-check' }; }
}

export function readOpsLog(): string {
  try {
    const f = path.join(config.opsStatusDir, 'ops.log');
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').slice(-200).join('\n') : '';
  } catch { return ''; }
}

export function opsBusy(): boolean {
  const s = readOpsStatus();
  return s.state === 'queued' || s.state === 'running';
}

/** Hands a request to the root helper (a systemd path unit watches the file). Returns the request id. */
export function requestOps(action: OpsAction, params: Record<string, unknown>, requestedBy: string): string {
  const id = randomUUID();
  mkdirSync(config.opsRequestDir, { recursive: true });
  const tmp = path.join(config.opsRequestDir, '.request.tmp');
  writeFileSync(tmp, JSON.stringify({ id, action, requestedBy, requestedAt: new Date().toISOString(), params }), { mode: 0o640 });
  renameSync(tmp, requestFile());
  return id;
}

/** Waits until the helper finished request `id` (or the time is up); returns its final status, or null. */
export async function waitForOps(id: string, timeoutMs: number, pollMs = 250): Promise<OpsStatus | null> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const s = readOpsJson<OpsStatus>('status.json');
    if (s?.id === id && (s.state === 'success' || s.state === 'failed')) return s;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}
