import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { clsx } from 'clsx';
import { CheckCircle2, Cpu, Download, Info, Power, RefreshCw, ShieldCheck } from 'lucide-react';
import { formatDate } from '../../lib/format';
import { checkOs, osKey, rebootOs, saveAutoUpdates, upgradeOs, type AutoUpdates, type OpsStatus } from '../../lib/system';
import { Badge, Button, Card, ErrorText, Field, Input, KeyValue, Modal, Notice, Select, Toggle } from '../../components/ui';
import type { OpsRunner } from './ops';

export function OpsProgress({ status, log, waiting }: { status: OpsStatus | undefined; log: string | undefined; waiting: boolean }) {
  const { t } = useTranslation();
  const running = status?.state === 'running' || status?.state === 'queued';
  const tone = waiting || running ? 'accent' : status?.state === 'success' ? 'ok' : status?.state === 'failed' ? 'danger' : 'neutral';
  const label = waiting ? t('system.state_waiting') : t(`system.state_${status?.state ?? 'idle'}`);
  return (
    <Card title={t('system.progress')}
      actions={(
        <Badge dot tone={tone}>
          {label}{status?.action && status.state !== 'idle' && !waiting ? ` · ${t(`system.action_${status.action}`, { defaultValue: status.action })}` : ''}
        </Badge>
      )}>
      <div aria-live="polite" className="mb-3 flex flex-col gap-1 empty:hidden">
        {running && status?.step && <p className="text-sm text-fg-2">{status.step}</p>}
        {status?.message && <p className="text-sm text-fg-2">{status.message}</p>}
        {!running && status?.finishedAt && <p className="text-xs text-fg-3">{t('system.finishedAt', { time: formatDate(status.finishedAt) })}</p>}
      </div>
      <pre className="max-h-80 overflow-auto rounded-xl border border-line bg-bg p-4 font-mono text-xs leading-relaxed text-fg-2" aria-label={t('system.log')} tabIndex={0}>
        {log || '—'}
      </pre>
    </Card>
  );
}

export function SystemTab({ ops, autoInstall, onAutoInstallSeen }: { ops: OpsRunner; autoInstall: boolean; onAutoInstallSeen: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const os = ops.data;
  const [install, setInstall] = useState<'all' | 'security' | null>(null);
  const [reboot, setReboot] = useState(false);
  const [rebooting, setRebooting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [auto, setAuto] = useState<AutoUpdates | null>(null);
  const [autoState, setAutoState] = useState<{ busy?: boolean; ok?: boolean; error?: unknown }>({});

  useEffect(() => { if (os && !auto) setAuto(os.autoUpdates); }, [os, auto]);
  // Deep link from the Security tab's "Install fixes".
  useEffect(() => {
    if (autoInstall && os) { setInstall('all'); onAutoInstallSeen(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoInstall, os]);

  // After a reboot request the server goes away; reload once it answers again.
  useEffect(() => {
    if (!rebooting) return;
    let wentDown = false;
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/system/os', { credentials: 'same-origin', headers: { 'x-restream': '1' } });
        if (res.ok && wentDown) window.location.reload();
        if (!res.ok && res.status >= 500) wentDown = true;
      } catch { wentDown = true; }
    }, 3000);
    return () => clearInterval(timer);
  }, [rebooting]);

  if (!os) return ops.os.error ? <ErrorText error={ops.os.error} /> : null;
  const off = !os.opsEnabled;
  const lxc = os.os?.virtualization === 'lxc';
  const security = os.packages.filter((p) => p.security).length;
  const autoDirty = auto && JSON.stringify(auto) !== JSON.stringify(os.autoUpdates);

  async function doInstall() {
    if (!install) return;
    const ok = await ops.run(() => upgradeOs(install === 'security'));
    if (ok) setInstall(null);
  }

  async function doReboot() {
    const ok = await ops.run(rebootOs);
    if (ok) { setReboot(false); setRebooting(true); }
  }

  async function saveAuto() {
    if (!auto) return;
    setAutoState({ busy: true });
    try {
      await saveAutoUpdates(auto);
      await qc.invalidateQueries({ queryKey: osKey });
      setAutoState({ ok: true });
      setTimeout(() => setAutoState((s) => (s.ok ? {} : s)), 3500);
    } catch (error) { setAutoState({ error }); }
  }

  return (
    <div className="flex flex-col gap-6">
      {(ops.error && !install && !reboot) ? <ErrorText error={ops.error} /> : null}

      {rebooting && (
        <Notice tone="accent" icon={<span className="block size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-hidden />}>
          <span className="font-medium" aria-live="polite">{t('system.rebooting')}</span>
          <span className="text-fg-2">{t('system.rebootingText')}</span>
        </Notice>
      )}

      {os.rebootRequired && !rebooting && (
        <Notice icon={<Power size={18} />}
          actions={<Button disabled={off || ops.busy} onClick={() => { ops.setError(null); setReboot(true); }}><Power size={16} /> {t(lxc ? 'system.restartContainer' : 'system.restartServer')}</Button>}>
          <span className="font-medium">{t('system.rebootRequired')}</span>
          <span className="text-fg-2">{t(lxc ? 'system.rebootRequiredLxc' : 'system.rebootRequiredVm')}</span>
          {os.rebootPackages.length > 0 && (
            <span className="font-mono text-xs text-fg-3">{os.rebootPackages.join(', ')}</span>
          )}
        </Notice>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 xl:grid-cols-[minmax(0,5fr)_minmax(0,3fr)]">
        <Card eyebrow={os.checkedAt ? t('system.checkedAt', { time: formatDate(os.checkedAt) }) : t('system.neverChecked')} title={t('system.packagesTitle')}
          actions={(
            <Button disabled={off || ops.busy} loading={checking || (ops.busy && os.status.action === 'os-check')} onClick={async () => { setChecking(true); await ops.run(checkOs); setChecking(false); }}>
              <RefreshCw size={16} /> {t('system.check')}
            </Button>
          )}>
          <div className="mb-5 flex flex-wrap items-center gap-x-6 gap-y-3">
            <div className="flex items-baseline gap-2">
              <span className="font-display text-4xl font-semibold tabular-nums">{os.packages.length}</span>
              <span className="text-sm text-fg-2">{t('system.packagesCount', { count: os.packages.length })}</span>
            </div>
            {security > 0 && (
              <div className="flex items-baseline gap-2">
                <span className="font-display text-4xl font-semibold text-warn tabular-nums">{security}</span>
                <span className="text-sm text-fg-2">{t('system.securityCount', { count: security })}</span>
              </div>
            )}
            <div className="ml-auto flex flex-wrap gap-2">
              <Button disabled={off || ops.busy || security === 0} onClick={() => { ops.setError(null); setInstall('security'); }}>
                <ShieldCheck size={16} /> {t('system.installSecurity')}
              </Button>
              <Button disabled={off || ops.busy || os.packages.length === 0} onClick={() => { ops.setError(null); setInstall('all'); }} className="border-accent/50 text-accent">
                <Download size={16} /> {t('system.install')}
              </Button>
            </div>
          </div>

          {os.packages.length === 0 ? (
            <div className="flex items-center gap-3 rounded-xl border border-line bg-bg px-4 py-5 text-sm">
              <CheckCircle2 size={20} className="shrink-0 text-ok" />
              <span className="text-fg-2">{os.checkedAt ? t('system.upToDate') : t('system.checkFirst')}</span>
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto border-t border-line sm:-mx-6">
              <table className="w-full min-w-[520px] text-left text-sm">
                <caption className="sr-only">{t('system.packagesTitle')}</caption>
                <thead className="border-b border-line">
                  <tr className="eyebrow">
                    <th scope="col" className="px-5 py-3 font-normal sm:px-6">{t('system.package')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('system.installed')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('system.candidate')}</th>
                    <th scope="col" className="px-5 py-3 text-right font-normal sm:px-6"><span className="sr-only">{t('system.kind')}</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {os.packages.map((p) => (
                    <tr key={p.name}>
                      <th scope="row" className="px-5 py-2.5 font-mono text-[13px] font-normal text-fg sm:px-6">{p.name}</th>
                      <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap text-fg-3">{p.current}</td>
                      <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap text-fg">{p.candidate}</td>
                      <td className="px-5 py-2.5 text-right sm:px-6">
                        {p.security ? <Badge tone="warn">{t('system.securityBadge')}</Badge> : <span className="font-mono text-[11px] text-fg-3">{p.origin}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <div className="flex flex-col gap-6">
          <Card eyebrow={t('system.serverEyebrow')} title={os.os?.name ?? '—'}>
            <KeyValue items={[
              [t('system.kernel'), os.os?.kernel ?? '—'],
              [t('system.virtualization'), os.os?.virtualization ? t(`system.virt_${os.os.virtualization}`, { defaultValue: os.os.virtualization }) : '—'],
              [t('system.arch'), os.os?.arch ?? '—'],
            ]} />
            {lxc && (
              <p className="mt-4 flex items-start gap-2.5 rounded-xl border border-line bg-bg px-3.5 py-3 text-xs leading-relaxed text-fg-2">
                <Info size={15} className="mt-px shrink-0 text-accent" /> {t('system.lxcNote')}
              </p>
            )}
            {os.os?.virtualization === 'kvm' && (
              <p className="mt-4 flex items-start gap-2.5 rounded-xl border border-line bg-bg px-3.5 py-3 text-xs leading-relaxed text-fg-2">
                <Cpu size={15} className="mt-px shrink-0 text-accent" /> {t('system.vmNote')}
              </p>
            )}
          </Card>

          {auto && (
            <Card title={t('system.autoTitle')}>
              <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void saveAuto(); }}>
                <Toggle checked={auto.enabled} disabled={off} onChange={(v) => setAuto({ ...auto, enabled: v })} label={t('system.autoEnabled')} />
                <div className={clsx('flex flex-col gap-4', !auto.enabled && 'opacity-50')}>
                  <Toggle checked={auto.securityOnly} disabled={off || !auto.enabled} onChange={(v) => setAuto({ ...auto, securityOnly: v })} label={t('system.autoSecurityOnly')} />
                  <Field label={t('system.autoReboot')} hint={t('system.autoRebootHint')}>
                    {(id) => (
                      <div className="flex gap-2">
                        <div className="min-w-0 flex-1"><Select id={id} disabled={off || !auto.enabled} value={auto.rebootTime === null ? 'never' : 'at'}
                          onChange={(e) => setAuto({ ...auto, rebootTime: e.target.value === 'never' ? null : (auto.rebootTime ?? '04:00') })}>
                          <option value="never">{t('system.autoRebootNever')}</option>
                          <option value="at">{t('system.autoRebootAt')}</option>
                        </Select></div>
                        {auto.rebootTime !== null && (
                          <div className="w-36 shrink-0"><Input type="time" aria-label={t('system.autoRebootTime')} disabled={off || !auto.enabled} value={auto.rebootTime}
                            onChange={(e) => setAuto({ ...auto, rebootTime: e.target.value || '04:00' })} className="font-mono text-sm" /></div>
                        )}
                      </div>
                    )}
                  </Field>
                </div>
                <ErrorText error={autoState.error} />
                <div className="flex items-center justify-end gap-3">
                  {autoState.ok && <span className="flex items-center gap-1.5 text-sm text-ok"><CheckCircle2 size={16} /> {t('common.saved')}</span>}
                  <Button type="submit" disabled={off || !autoDirty} loading={autoState.busy}>{t('common.save')}</Button>
                </div>
              </form>
            </Card>
          )}
        </div>
      </div>

      <OpsProgress status={os.status} log={os.log} waiting={ops.waiting} />

      <Modal open={!!install} onClose={() => setInstall(null)} title={install === 'security' ? t('system.installSecurity') : t('system.install')}>
        <p className="text-sm leading-relaxed text-fg-2">
          {install === 'security' ? t('system.installSecurityText', { count: security }) : t('system.installText', { count: os.packages.length })}
        </p>
        <p className="text-sm leading-relaxed text-fg-2">{t('system.installKeepsRunning')}</p>
        <ErrorText error={ops.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setInstall(null)}>{t('common.cancel')}</Button>
          <Button variant="primary" disabled={off} onClick={doInstall}><Download size={16} /> {t('system.installConfirm')}</Button>
        </div>
      </Modal>

      <Modal open={reboot} onClose={() => setReboot(false)} title={t(lxc ? 'system.restartContainer' : 'system.restartServer')}>
        <p className="text-sm leading-relaxed text-fg-2">{t(lxc ? 'system.rebootTextLxc' : 'system.rebootText')}</p>
        <p className="rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-sm text-fg">{t('system.rebootLive')}</p>
        <ErrorText error={ops.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setReboot(false)}>{t('common.cancel')}</Button>
          <Button variant="danger" onClick={doReboot}><Power size={16} /> {t('system.rebootConfirm')}</Button>
        </div>
      </Modal>
    </div>
  );
}
