import { useMemo, useState } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { clsx } from 'clsx';
import { ExternalLink, Radar, ShieldCheck, Wrench } from 'lucide-react';
import { formatDate } from '../../lib/format';
import { cveUrl, opsActive, scanSecurity, type SecurityReport, type Severity } from '../../lib/system';
import { Badge, Button, Card, ErrorText, KeyValue, Toggle } from '../../components/ui';
import { OpsProgress } from './SystemTab';
import type { OpsRunner } from './ops';

const severities: Severity[] = ['high', 'medium', 'low', 'unknown'];
const sevTone = { high: 'danger', medium: 'warn', low: 'neutral', unknown: 'neutral' } as const;
const sevBar = { high: 'bg-danger', medium: 'bg-warn', low: 'bg-fg-3', unknown: 'bg-line-strong' } as const;

export function SecurityTab({ ops, report, onInstallFixes }: { ops: OpsRunner; report: UseQueryResult<SecurityReport>; onInstallFixes: () => void }) {
  const { t } = useTranslation();
  const r = report.data;
  const off = !ops.data?.opsEnabled;
  const [onlyFixable, setOnlyFixable] = useState(true);

  const fixableBySev = useMemo(() => {
    const m: Record<Severity, number> = { high: 0, medium: 0, low: 0, unknown: 0 };
    r?.os.items.forEach((i) => { if (i.fixed) m[i.severity] += 1; });
    return m;
  }, [r]);
  const items = (r?.os.items ?? []).filter((i) => !onlyFixable || i.fixed);
  const [starting, setStarting] = useState(false);
  const status = ops.data?.status ?? r?.status;
  const scanning = starting || (status?.action === 'security-scan' && opsActive(status));

  return (
    <div className="flex flex-col gap-6">
      <ErrorText error={ops.error ?? report.error} />

      <Card eyebrow={r?.scannedAt ? t('security.scannedAt', { time: formatDate(r.scannedAt) }) : t('security.neverScanned')} title={t('security.summaryTitle')}
        actions={<Button disabled={off || ops.busy} loading={scanning} onClick={async () => { setStarting(true); await ops.run(scanSecurity); setStarting(false); }}><Radar size={16} /> {scanning ? t('security.scanning') : t('security.scan')}</Button>}>
        {!r?.scannedAt ? (
          <p className="text-sm leading-relaxed text-fg-2">{t('security.scanFirst')}</p>
        ) : (
          <div className="flex flex-col gap-6">
            <div className="grid gap-6 sm:grid-cols-[auto_auto_1fr] sm:items-end">
              <div className="flex flex-col gap-1">
                <span className="text-sm text-fg-2">{t('security.total')}</span>
                <span className="font-display text-4xl font-semibold tabular-nums">{r.os.total}</span>
              </div>
              <div className="flex flex-col gap-1 sm:border-l sm:border-line sm:pl-6">
                <span className="text-sm text-fg-2">{t('security.fixable')}</span>
                <span className={clsx('font-display text-4xl font-semibold tabular-nums', r.os.fixable > 0 ? 'text-danger' : 'text-ok')}>{r.os.fixable}</span>
              </div>
              <div className="flex flex-col gap-2 sm:pl-2">
                {r.os.fixable > 0 && (
                  <>
                    <div className="flex h-2 overflow-hidden rounded-full bg-surface-2" role="img"
                      aria-label={severities.map((s) => `${t(`security.sev_${s}`)} ${fixableBySev[s]}`).join(', ')}>
                      {severities.map((s) => fixableBySev[s] > 0 && (
                        <span key={s} className={sevBar[s]} style={{ width: `${(fixableBySev[s] / r.os.fixable) * 100}%` }} />
                      ))}
                    </div>
                    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-2">
                      {severities.map((s) => (
                        <li key={s} className="flex items-center gap-1.5">
                          <span className={clsx('size-2 rounded-full', sevBar[s])} aria-hidden />
                          {t(`security.sev_${s}`)} <span className="font-mono tabular-nums text-fg">{fixableBySev[s]}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </div>
            {r.os.fixable > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/[0.06] px-4 py-3">
                <p className="max-w-xl text-sm leading-relaxed text-fg-2">{t('security.fixableText', { count: r.os.fixable })}</p>
                <Button disabled={off || ops.busy} onClick={onInstallFixes} className="border-accent/50 text-accent"><Wrench size={16} /> {t('security.installFixes')}</Button>
              </div>
            ) : (
              <p className="flex items-center gap-2 text-sm text-ok"><ShieldCheck size={16} /> {t('security.nothingFixable')}</p>
            )}
          </div>
        )}
      </Card>

      {r?.scannedAt && (
        <section aria-labelledby="cve-title" className="overflow-hidden rounded-2xl border border-line bg-surface">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4 sm:px-6">
            <h2 id="cve-title" className="font-display text-lg font-semibold">{t('security.listTitle')}</h2>
            <Toggle checked={onlyFixable} onChange={setOnlyFixable} label={t('security.onlyFixable')} />
          </header>
          {items.length === 0 ? (
            <p className="px-5 py-6 text-sm text-fg-2 sm:px-6">{onlyFixable ? t('security.noneFixable') : t('security.none')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[600px] text-left text-sm">
                <caption className="sr-only">{t('security.listTitle')}</caption>
                <thead className="border-b border-line">
                  <tr className="eyebrow">
                    <th scope="col" className="px-5 py-3 font-normal sm:px-6">{t('security.cve')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('system.package')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('security.severity')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('security.vector')}</th>
                    <th scope="col" className="px-5 py-3 text-right font-normal sm:px-6">{t('common.status')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {items.map((i) => (
                    <tr key={`${i.cve}-${i.package}`}>
                      <th scope="row" className="px-5 py-2.5 font-normal sm:px-6">
                        <a href={cveUrl(i.cve)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded font-mono text-[13px] text-accent hover:underline">
                          {i.cve} <ExternalLink size={12} aria-hidden /><span className="sr-only">{t('security.opensTracker')}</span>
                        </a>
                      </th>
                      <td className="px-3 py-2.5 font-mono text-xs text-fg">{i.package}</td>
                      <td className="px-3 py-2.5"><Badge tone={sevTone[i.severity]}>{t(`security.sev_${i.severity}`)}</Badge></td>
                      <td className="px-3 py-2.5 text-xs text-fg-2">{i.remote ? t('security.remote') : t('security.local')}</td>
                      <td className="px-5 py-2.5 text-right sm:px-6">
                        {i.fixed ? <Badge tone="ok" dot>{t('security.fixAvailable')}</Badge> : <span className="text-xs text-fg-3">{t('security.noFix')}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {r && (
        <Card title={t('security.appTitle')}>
          <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <KeyValue items={[
              ['Node.js', r.app.node],
              [t('security.dependencies'), t(`security.dep_${r.app.dependencies}`, { defaultValue: r.app.dependencies })],
              [t('security.advisories'), String(r.app.advisories.length)],
            ]} />
            <p className="text-xs leading-relaxed text-fg-3">{t('security.appText')}</p>
          </div>
        </Card>
      )}

      {ops.data && <OpsProgress status={ops.data.status} log={ops.data.log} waiting={ops.waiting} />}
    </div>
  );
}
