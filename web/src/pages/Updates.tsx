import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Boxes, HardDrive, Info, Package, ShieldAlert, Sparkles, TriangleAlert } from 'lucide-react';
import { api, type SystemInfo } from '../lib/api';
import { opsActive, securityKey, upgradeAll, upgradeOs, type SecurityReport } from '../lib/system';
import { Badge, Button, ErrorText, Modal, Notice, PageHeader, Tabs, tabPanelProps } from '../components/ui';
import { RestreamTab, type RestreamStatus } from './updates/RestreamTab';
import { SystemTab } from './updates/SystemTab';
import { SecurityTab } from './updates/SecurityTab';
import { ComponentsTab } from './updates/ComponentsTab';
import { useOpsRunner } from './updates/ops';

const tabs = ['restream', 'system', 'security', 'components'] as const;
type Tab = (typeof tabs)[number];

export function Updates() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: Tab = (tabs as readonly string[]).includes(raw ?? '') ? (raw as Tab) : 'restream';
  const setTab = (k: Tab, extra: Record<string, string> = {}) => setParams(k === 'restream' ? extra : { tab: k, ...extra }, { replace: false });

  const ops = useOpsRunner();
  const os = ops.data;
  const info = useQuery({ queryKey: ['info'], queryFn: () => api<SystemInfo>('/api/system/info') });
  const security = useQuery({
    queryKey: securityKey, queryFn: () => api<SecurityReport>('/api/system/security'), enabled: !!os?.opsEnabled,
    // A scan that is queued or running (also one started elsewhere) refreshes the list until it is done.
    refetchInterval: (q) => (q.state.data?.status.action === 'security-scan' && opsActive(q.state.data.status) ? 2000 : false),
  });

  const [confirmAll, setConfirmAll] = useState(false);
  const [allId, setAllId] = useState<string | null>(null);
  const [appStep, setAppStep] = useState<'waiting' | 'seen' | null>(null);
  const [allError, setAllError] = useState<unknown>(null);
  const [starting, setStarting] = useState(false);
  const opsOff = os && !os.opsEnabled;
  const updaterOn = !!info.data?.updaterEnabled;
  const st = os?.status;
  // Step 2 is the existing Restream update; poll its status while it is ours to show.
  const app = useQuery({
    queryKey: ['update-status'],
    queryFn: () => api<RestreamStatus>('/api/system/update/status'),
    refetchInterval: appStep ? 2000 : false,
    enabled: !!appStep,
  });

  // "Update everything" runs on the server (helper action upgrade-all): system packages, then the Restream update.
  const systemStep = st?.action === 'upgrade-all' && opsActive(st);
  useEffect(() => {
    if (!allId || st?.id !== allId) return;
    if (st.state === 'success') {
      setAllId(null);
      if (updaterOn) { setAppStep('waiting'); void qc.invalidateQueries({ queryKey: ['update-status'] }); setTab('restream'); }
    }
    if (st.state === 'failed') { setAllId(null); setAllError(new Error('system_upgrade_failed')); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allId, st?.id, st?.state, updaterOn]);
  const appState = app.data?.state;
  useEffect(() => {
    if (!appStep || !appState) return;
    if (appState === 'queued' || appState === 'running') { if (appStep !== 'seen') setAppStep('seen'); } else if (appStep === 'seen') setAppStep(null);
  }, [appStep, appState]);

  async function updateEverything() {
    setAllError(null);
    setStarting(true);
    // Without the Restream updater (development install) only the system packages can be updated.
    const id = await ops.run(() => (updaterOn && info.data ? upgradeAll(info.data.channel) : upgradeOs(false)));
    setStarting(false);
    if (!id) return;
    setAllId(id);
    setConfirmAll(false);
    setTab('system');
  }

  const pkgCount = os?.packages.length ?? 0;
  const fixable = security.data?.os.fixable ?? 0;
  const items = [
    { key: 'restream' as const, label: t('system.tab_restream'), icon: <Sparkles size={16} /> },
    {
      key: 'system' as const, label: t('system.tab_system'), icon: <HardDrive size={16} />,
      badge: pkgCount > 0 ? <Badge tone={os?.securityCount ? 'warn' : 'neutral'}>{pkgCount}</Badge> : undefined,
    },
    {
      key: 'security' as const, label: t('system.tab_security'), icon: <ShieldAlert size={16} />,
      badge: fixable > 0 ? <Badge tone="danger">{fixable}</Badge> : undefined,
    },
    { key: 'components' as const, label: t('system.tab_components'), icon: <Boxes size={16} /> },
  ];

  return (
    <>
      <PageHeader eyebrow={t('nav.administration')} title={t('updates.title')} subtitle={t('system.pageSubtitle')}
        actions={(
          <Button variant="primary" disabled={!os || opsOff || ops.busy || !!allId || !!appStep} onClick={() => { ops.setError(null); setConfirmAll(true); }}>
            <Package size={16} /> {t('system.updateAll')}
          </Button>
        )} />

      <div className="mb-6 flex flex-col gap-3 empty:hidden">
        <ErrorText error={allError} />
        {(systemStep || appStep) && (
          <Notice tone="accent" icon={<span className="block size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-hidden />}>
            <span className="font-medium">{t('system.updateAllRunning')}</span>
            <span className="text-fg-2" aria-live="polite">{systemStep ? t('system.updateAllStep1') : t('system.updateAllStep2')}</span>
            {systemStep && st?.step && <span className="truncate font-mono text-xs text-fg-3">{st.step}</span>}
          </Notice>
        )}
        {opsOff && (tab === 'system' || tab === 'security') && (
          <Notice icon={<TriangleAlert size={18} />}>
            <span className="font-medium">{t('system.opsUnavailableTitle')}</span>
            <span className="text-fg-2">{t('system.opsUnavailable')} <code className="font-mono text-[13px] text-fg">restream-update</code></span>
          </Notice>
        )}
      </div>

      <Tabs idBase="updates" label={t('updates.title')} items={items} value={tab} onChange={(k) => setTab(k)} />

      <div {...tabPanelProps('updates', tab)} className="focus:outline-none">
        {tab === 'restream' && <RestreamTab />}
        {tab === 'system' && <SystemTab ops={ops} autoInstall={params.get('install') === '1'} onAutoInstallSeen={() => setTab('system')} />}
        {tab === 'security' && <SecurityTab ops={ops} report={security} onInstallFixes={() => setTab('system', { install: '1' })} />}
        {tab === 'components' && <ComponentsTab os={os} loading={ops.os.isLoading} onOpenRestream={() => setTab('restream')} />}
      </div>

      <Modal open={confirmAll} onClose={() => setConfirmAll(false)} title={t('system.updateAll')}>
        <p className="text-sm leading-relaxed text-fg-2">{t('system.updateAllText')}</p>
        <ol className="flex flex-col gap-2 text-sm">
          <li className="flex items-start gap-3 rounded-xl border border-line bg-bg px-3.5 py-3">
            <span className="mt-px font-mono text-xs text-accent">1</span>
            <span className="flex flex-col gap-0.5"><span className="font-medium">{t('system.updateAllStep1Title')}</span><span className="text-xs text-fg-3">{t('system.updateAllStep1Text', { count: pkgCount })}</span></span>
          </li>
          <li className="flex items-start gap-3 rounded-xl border border-line bg-bg px-3.5 py-3">
            <span className="mt-px font-mono text-xs text-accent">2</span>
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">{t('system.updateAllStep2Title')}</span>
              <span className="text-xs text-fg-3">{updaterOn ? t('system.updateAllStep2Text', { channel: t(`channel.${info.data?.channel ?? 'production'}`) }) : t('system.updateAllNoUpdater')}</span>
            </span>
          </li>
        </ol>
        <p className="flex items-start gap-2 text-xs leading-relaxed text-fg-3"><Info size={14} className="mt-0.5 shrink-0 text-accent" /> {t('system.updateAllOnServer')}</p>
        <ErrorText error={ops.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmAll(false)}>{t('common.cancel')}</Button>
          <Button variant="primary" loading={starting} onClick={updateEverything}>{t('system.updateAllConfirm')}</Button>
        </div>
      </Modal>
    </>
  );
}
