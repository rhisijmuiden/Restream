import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { clsx } from 'clsx';
import {
  Ban, CheckCircle2, Globe, Pencil, Plus, Power, Radio, Server, ShieldCheck, ShieldOff, SlidersHorizontal, Terminal, Trash2, TriangleAlert, UserRound,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { formatDate } from '../lib/format';
import {
  applyFirewall, confirmFirewall, coversPort, firewallKey, firewallStatusKey, hitsReserved, ipInSources, isCidr, isPorts, LIMITS, newId, saveFirewall, validateFirewall,
  firewallStatus, type BlockedAddress, type CustomRule, type FirewallConfig, type FirewallPorts, type FirewallResponse, type FirewallStatus, type IngestMode, type TrustedServer,
} from '../lib/system';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, Notice, PageHeader, Select, Toggle } from '../components/ui';
import { CountdownRing, InlineError, Segmented, SourceList, useIssueText } from '../components/firewall';

type Flow =
  | { step: 'confirm'; enabled: boolean }
  | { step: 'lockout'; enabled: boolean }
  | { step: 'waiting'; enabled: boolean; deadline: number; total: number }
  | { step: 'done'; enabled: boolean }
  | { step: 'rolledBack' };

const ROLLBACK_SECONDS = 60;

export function Firewall() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: firewallKey, queryFn: () => api<FirewallResponse>('/api/firewall') });
  const [flow, setFlow] = useState<Flow | null>(null);
  const [flowHidden, setFlowHidden] = useState(false);
  const status = useQuery({
    queryKey: firewallStatusKey,
    queryFn: () => api<FirewallStatus>('/api/firewall/status'),
    refetchInterval: flow?.step === 'waiting' ? 2000 : 15000,
    retry: flow?.step === 'waiting' ? false : 3,
  });
  const [form, setForm] = useState<FirewallConfig | null>(null);
  const [serverIssues, setServerIssues] = useState<Record<string, string>>({});
  const [save, setSave] = useState<{ busy?: boolean; ok?: boolean; error?: unknown }>({});
  const [flowError, setFlowError] = useState<unknown>(null);
  const [applying, setApplying] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [editTrusted, setEditTrusted] = useState<TrustedServer | null>(null);
  const [editBlocked, setEditBlocked] = useState<BlockedAddress | null>(null);
  const [editRule, setEditRule] = useState<CustomRule | null>(null);
  const issueText = useIssueText();
  /** The deadline of the change this page confirmed, so a status that still shows it does not start over. */
  const confirmed = useRef<string | null>(null);

  useEffect(() => { if (q.data && !form) setForm(q.data.config); }, [q.data, form]);

  // An apply is waiting for its confirm (e.g. after a reload): confirm it, reaching the server is the proof.
  const st = status.data;
  useEffect(() => {
    if (st?.pending && !flow && st.pending.confirmBefore !== confirmed.current) startWaiting(form?.enabled ?? true, st.pending.confirmBefore);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st?.pending]);

  // The confirm loop: wait until the helper has loaded the rules (pending.loadedAt), then confirm; until the deadline.
  const flowRef = useRef(flow);

  flowRef.current = flow;
  useEffect(() => {
    if (flow?.step !== 'waiting') return;
    let stop = false;
    const tick = setInterval(() => setNow(Date.now()), 250);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const finish = (next: Flow) => {
      setFlow(next); setFlowHidden(false);
      void qc.invalidateQueries({ queryKey: firewallStatusKey });
      void qc.invalidateQueries({ queryKey: firewallKey });
    };
    const attempt = async () => {
      const started = Date.now();
      while (!stop && flowRef.current?.step === 'waiting') {
        const cur = flowRef.current;
        if (Date.now() > cur.deadline + 3000) { finish({ step: 'rolledBack' }); return; }
        let s: FirewallStatus | null = null;
        try { s = await firewallStatus(); } catch { /* not reachable (yet): keep trying until the deadline */ }
        if (stop) return;
        if (s?.pending?.loadedAt) {
          // The rules are loaded: take the helper's exact deadline (unless the clocks clearly differ), then confirm.
          const exact = Date.parse(s.pending.confirmBefore);
          if (Number.isFinite(exact) && exact > Date.now() && exact - Date.now() <= 120_000 && Math.abs(exact - cur.deadline) > 1000) {
            setFlow({ ...cur, deadline: exact });
          }
          try {
            await confirmFirewall();
            confirmed.current = s.pending.confirmBefore;
            if (!stop) finish({ step: 'done', enabled: cur.enabled });
            return;
          } catch (err) {
            if (err instanceof ApiError && err.code === 'nothing_to_confirm') { finish({ step: 'rolledBack' }); return; }
            // not_loaded_yet, ops_busy or no connection: try again.
          }
        } else if (s && !s.pending && Date.now() - started > 4000) {
          // The helper finished without a pending change: it could not load the rules, or already reverted them.
          finish({ step: 'rolledBack' });
          return;
        }
        await sleep(2000);
      }
    };
    const first = setTimeout(attempt, 1000);
    return () => { stop = true; clearInterval(tick); clearTimeout(first); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flow?.step]);

  const ports = q.data?.ports;
  const clientIp = q.data?.clientIp ?? '';
  const clientIssues = useMemo(() => (form && ports ? validateFirewall(form, ports) : {}), [form, ports]);
  const issues = { ...clientIssues, ...serverIssues };

  if (q.error) return <><PageHeader eyebrow={t('nav.administration')} title={t('firewall.title')} /><ErrorText error={q.error} /></>;
  if (!form || !q.data || !ports) return null;
  const saved = q.data.config;
  const dirty = JSON.stringify(form) !== JSON.stringify(saved);
  const off = st ? !st.opsEnabled : false;
  const unsupported = st?.supported === false;
  const neverRan = !!st && st.opsEnabled && st.supported === null;
  // The hashes leave out `enabled`, so they only mean something while the firewall is active.
  const unapplied = !!st && st.active && st.configHash !== st.appliedHash;
  const issueCount = Object.keys(issues).length;
  const lockOut = form.web.sources.length > 0 && !!clientIp && !ipInSources(clientIp, form.web.sources);
  // SSH clients are not known to the console: only a hint when the browser's address is not on the SSH list.
  const sshCheck = form.ssh.sources.length > 0 && !!clientIp && !ipInSources(clientIp, form.ssh.sources);

  function startWaiting(enabled: boolean, confirmBefore: string) {
    let deadline = Date.parse(confirmBefore);
    const left = deadline - Date.now();
    // Guard against a clock difference between this browser and the server.
    if (!Number.isFinite(deadline) || left <= 0 || left > 120_000) deadline = Date.now() + ROLLBACK_SECONDS * 1000;
    setNow(Date.now());
    setFlow({ step: 'waiting', enabled, deadline, total: Math.max(1, Math.round((deadline - Date.now()) / 1000)) });
    setFlowHidden(false);
  }

  const set = (patch: Partial<FirewallConfig>) => { setForm({ ...form, ...patch }); setServerIssues({}); };

  async function doSave() {
    if (!form) return;
    setSave({ busy: true });
    try {
      const res = await saveFirewall(form);
      qc.setQueryData<FirewallResponse>(firewallKey, (d) => (d ? { ...d, config: res.config } : d));
      setForm(res.config);
      setServerIssues({});
      void qc.invalidateQueries({ queryKey: firewallStatusKey });
      setSave({ ok: true });
      setTimeout(() => setSave((s) => (s.ok ? {} : s)), 3500);
    } catch (error) {
      if (error instanceof ApiError && error.issues) setServerIssues(Object.fromEntries(error.issues.map((i) => [i.path, issueCode(i.path, i.message)])));
      if (error instanceof ApiError && error.code === 'port_reserved' && error.detail && form) {
        // Mark the deny rule(s) that cover the reserved port the server named.
        const marks = Object.fromEntries(form.rules.flatMap((r, i) => (r.action === 'deny' && coversPort(r.ports, Number(error.detail)) ? [[`rules.${i}.ports`, 'port_reserved']] : [])));
        setServerIssues(marks);
      }
      setSave({ error });
    }
  }

  async function doApply(enabled: boolean, force: boolean) {
    setApplying(true); setFlowError(null);
    try {
      const res = await applyFirewall(enabled, force);
      // No rollback window (e.g. turning the firewall off): nothing to confirm.
      if (!res.confirmBefore) {
        setFlow({ step: 'done', enabled });
        void qc.invalidateQueries({ queryKey: firewallStatusKey });
      } else startWaiting(enabled, res.confirmBefore);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'would_lock_out' && !force) setFlow({ step: 'lockout', enabled });
      else setFlowError(err);
    } finally { setApplying(false); }
  }

  const seconds = flow?.step === 'waiting' ? Math.max(0, (flow.deadline - now) / 1000) : 0;
  const closeFlow = () => {
    if (flow?.step === 'waiting') setFlowHidden(true);
    else { setFlow(null); setFlowError(null); }
  };

  // ── Port overview ──
  const access = (sources: string[]) => (sources.length ? { tone: 'accent' as const, text: t('firewall.accessLimited', { count: sources.length }) } : { tone: 'neutral' as const, text: t('firewall.accessAnyone') });
  const ingest = (m: IngestMode) => (m === 'trusted' ? { tone: 'accent' as const, text: t('firewall.accessTrusted') } : { tone: 'neutral' as const, text: t('firewall.accessStreamKey') });
  const tiles: { key: string; name: string; port: string; proto: string; state: { tone: 'accent' | 'neutral' | 'danger'; text: string }; icon: ReactNode }[] = [
    { key: 'ssh', name: 'SSH', port: ports.ssh.join(', '), proto: 'TCP', state: access(form.ssh.sources), icon: <Terminal size={16} /> },
    { key: 'web', name: t('firewall.web'), port: `${ports.http}, ${ports.https}`, proto: 'TCP', state: access(form.web.sources), icon: <Globe size={16} /> },
    { key: 'rtmp', name: 'RTMP', port: String(ports.rtmp), proto: 'TCP', state: ingest(form.ingest.rtmp), icon: <Radio size={16} /> },
    { key: 'srt', name: 'SRT', port: String(ports.srt), proto: 'UDP', state: ingest(form.ingest.srt), icon: <Radio size={16} /> },
    { key: 'webrtc', name: 'WebRTC', port: String(ports.webrtc), proto: 'UDP', state: form.webrtc.open ? { tone: 'neutral', text: t('firewall.accessAnyone') } : { tone: 'danger', text: t('firewall.accessClosed') }, icon: <UserRound size={16} /> },
    { key: 'icmp', name: 'Ping', port: 'ICMP', proto: '', state: form.icmp ? { tone: 'neutral', text: t('firewall.accessAnswers') } : { tone: 'danger', text: t('firewall.accessClosed') }, icon: <SlidersHorizontal size={16} /> },
  ];

  const active = !!st?.active;
  const canApply = !off && !unsupported && !dirty && issueCount === 0 && !applying && flow?.step !== 'waiting';

  return (
    <div className={clsx(dirty && 'pb-24')}>
      <PageHeader eyebrow={t('nav.administration')} title={t('firewall.title')} subtitle={t('firewall.subtitle')} />

      <div className="mb-6 flex flex-col gap-3 empty:hidden">
        {off && (
          <Notice icon={<TriangleAlert size={18} />}>
            <span className="font-medium">{t('system.opsUnavailableTitle')}</span>
            <span className="text-fg-2">{t('system.opsUnavailable')} <code className="font-mono text-[13px] text-fg">restream-update</code></span>
          </Notice>
        )}
        {neverRan && (
          <Notice tone="neutral" icon={<ShieldOff size={18} />}>
            <span className="font-medium">{t('firewall.neverRanTitle')}</span>
            <span className="text-fg-2">{t('firewall.neverRan')}</span>
          </Notice>
        )}
        {unsupported && (
          <Notice tone="neutral" icon={<ShieldOff size={18} />}>
            <span className="font-medium">{t('firewall.unsupportedTitle')}</span>
            <span className="text-fg-2">{t('firewall.unsupported')}</span>
          </Notice>
        )}
        {flow?.step === 'waiting' && flowHidden && (
          <Notice tone="accent" icon={<span className="block size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-hidden />}
            actions={<Button onClick={() => setFlowHidden(false)}>{t('firewall.show')}</Button>}>
            <span className="font-medium">{t('firewall.confirming')}</span>
            <span className="text-fg-2">{t('firewall.secondsLeft', { count: Math.ceil(seconds) })}</span>
          </Notice>
        )}
      </div>

      {/* Status and port overview */}
      <section aria-labelledby="fw-status" className="mb-6 overflow-hidden rounded-2xl border border-line bg-surface">
        <div className="flex flex-wrap items-start gap-5 p-5 sm:p-6">
          <div className={clsx('flex size-12 shrink-0 items-center justify-center rounded-2xl border', active ? 'border-accent/40 bg-accent/10 text-accent' : 'border-line bg-bg text-fg-3')}>
            {active ? <ShieldCheck size={24} /> : <ShieldOff size={24} />}
          </div>
          <div className="flex min-w-0 flex-1 basis-64 flex-col gap-2">
            <h2 id="fw-status" className="font-display text-xl font-semibold">{active ? t('firewall.statusOn') : t('firewall.statusOff')}</h2>
            <div className="flex flex-wrap gap-2">
              {st && <Badge dot tone={active ? 'ok' : 'neutral'}>{active ? t('firewall.active') : t('firewall.inactive')}</Badge>}
              {unapplied && <Badge dot tone="warn">{t('firewall.unapplied')}</Badge>}
              {dirty && <Badge tone="warn">{t('firewall.unsaved')}</Badge>}
              {st?.pending && <Badge dot tone="accent">{t('firewall.pendingConfirm')}</Badge>}
            </div>
            <p className="text-sm leading-relaxed text-fg-2">
              {active ? t('firewall.statusOnText') : t('firewall.statusOffText')}
              {st?.appliedAt && <> {t('firewall.appliedAt', { time: formatDate(st.appliedAt) })}</>}
            </p>
            {st?.otherFirewall && (
              <p className="flex items-start gap-2 text-sm text-warn"><TriangleAlert size={16} className="mt-0.5 shrink-0" /> {t('firewall.otherFirewall', { name: st.otherFirewall })}</p>
            )}
            {st?.message && <p className="text-sm text-fg-2">{st.message}</p>}
          </div>
          <div className="flex w-full flex-col items-stretch gap-3 sm:w-auto sm:items-end">
            {typeof st?.counters?.dropped === 'number' && active && (
              <div className="flex items-baseline gap-2 sm:justify-end">
                <span className="font-display text-3xl font-semibold tabular-nums">{st.counters!.dropped!.toLocaleString()}</span>
                <span className="text-sm text-fg-2">{t('firewall.dropped')}</span>
              </div>
            )}
            <div className="flex flex-wrap gap-2 sm:justify-end">
              {active && (
                <Button variant="danger" disabled={off || applying || flow?.step === 'waiting'} onClick={() => setFlow({ step: 'confirm', enabled: false })}>
                  <Power size={16} /> {t('firewall.turnOff')}
                </Button>
              )}
              <Button variant="primary" disabled={!canApply || (active && !unapplied)} onClick={() => setFlow({ step: 'confirm', enabled: true })}>
                <ShieldCheck size={16} /> {active ? t('firewall.apply') : t('firewall.turnOn')}
              </Button>
            </div>
            {dirty && <span className="text-xs text-fg-3 sm:text-right">{t('firewall.saveFirst')}</span>}
          </div>
        </div>
        <ErrorText error={flow ? null : flowError} />
        <div className="border-t border-line bg-bg/40 px-5 py-4 sm:px-6">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium">{t('firewall.portsTitle')}</h3>
            {!active && <span className="text-xs text-fg-3">{t('firewall.portsNotEnforced')}</span>}
          </div>
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
            {tiles.map((x) => (
              <li key={x.key} className={clsx('flex flex-col gap-1.5 rounded-xl border bg-surface px-3.5 py-3', x.state.tone === 'accent' ? 'border-accent/40' : x.state.tone === 'danger' ? 'border-danger/40' : 'border-line')}>
                <span className="flex items-center gap-2 text-sm font-medium">
                  <span className={clsx(x.state.tone === 'accent' ? 'text-accent' : x.state.tone === 'danger' ? 'text-danger' : 'text-fg-3')}>{x.icon}</span>
                  {x.name}
                </span>
                <span className="font-mono text-xs text-fg-2">{x.port}{x.proto && <span className="text-fg-3">/{x.proto}</span>}</span>
                <span className={clsx('flex items-center gap-1.5 text-xs', x.state.tone === 'accent' ? 'text-accent' : x.state.tone === 'danger' ? 'text-danger' : 'text-fg-2')}>
                  <span className="size-1.5 shrink-0 rounded-full bg-current" aria-hidden /> {x.state.text}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <div className="flex flex-col gap-6">
        {/* Trusted servers and who may publish */}
        <Card eyebrow={t('firewall.trustedEyebrow')} title={t('firewall.trustedTitle')}
          actions={<Button disabled={form.trusted.length >= LIMITS.entries} onClick={() => setEditTrusted({ id: '', name: '', cidr: '', note: '' })}><Plus size={16} /> {t('firewall.addTrusted')}</Button>}>
          <p className="-mt-2 mb-5 max-w-3xl text-sm leading-relaxed text-fg-2">{t('firewall.trustedText')}</p>
          <div className="mb-6 grid gap-4 lg:grid-cols-2">
            {(['rtmp', 'srt'] as const).map((p) => (
              <div key={p} className="flex flex-col gap-2">
                <span className="flex items-baseline gap-2 text-[13px] font-medium text-fg-2">
                  {t('firewall.ingestLabel', { protocol: p.toUpperCase() })}
                  <span className="font-mono text-[11px] text-fg-3">{p === 'rtmp' ? `${ports.rtmp}/TCP` : `${ports.srt}/UDP`}</span>
                </span>
                <Segmented<IngestMode> label={t('firewall.ingestLabel', { protocol: p.toUpperCase() })} value={form.ingest[p]}
                  onChange={(v) => set({ ingest: { ...form.ingest, [p]: v } })}
                  options={[{ key: 'any', label: t('firewall.ingestAny') }, { key: 'trusted', label: t('firewall.ingestTrusted') }]} />
                {issues[`ingest.${p}`] ? <InlineError>{issueText(issues[`ingest.${p}`])}</InlineError>
                  : form.ingest[p] === 'trusted' && <p className="text-xs leading-relaxed text-fg-3">{t('firewall.ingestImmediate')}</p>}
              </div>
            ))}
          </div>
          <EntryTable
            empty={t('firewall.trustedEmpty')}
            cols={[t('common.name'), t('firewall.address'), t('firewall.note')]}
            rows={form.trusted.map((s, i) => ({
              id: s.id,
              cells: [
                <span className="font-medium">{s.name}</span>,
                <span className="font-mono text-[13px]">{s.cidr}</span>,
                <span className="text-fg-3">{s.note || '—'}</span>,
              ],
              error: issueText(issues[`trusted.${i}.cidr`] ?? issues[`trusted.${i}.name`] ?? issues[`trusted.${i}.note`]),
              label: s.name,
              onEdit: () => setEditTrusted(s),
              onDelete: () => set({ trusted: form.trusted.filter((x) => x.id !== s.id) }),
            }))} />
        </Card>

        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-2">
          <Card eyebrow={`SSH · ${ports.ssh.join(', ')}/TCP`} title={t('firewall.sshTitle')}>
            <div className="flex flex-col gap-5">
              {sshCheck && (
                <Notice tone="warn" icon={<TriangleAlert size={18} />}>
                  <span className="font-medium">{t('firewall.sshCheckTitle')}</span>
                  <span className="text-fg-2">{t('firewall.sshCheck', { ip: clientIp })}</span>
                </Notice>
              )}
              <SourceList label={t('firewall.sources')} emptyText={t('firewall.fromAnywhere')} value={form.ssh.sources}
                onChange={(v) => set({ ssh: { ...form.ssh, sources: v } })} issues={listIssues(issues, 'ssh.sources', form.ssh.sources.length)} />
              <Toggle checked={form.ssh.bruteForceProtection} onChange={(v) => set({ ssh: { ...form.ssh, bruteForceProtection: v } })} label={t('firewall.bruteForce')} />
              <p className="-mt-3 pl-14 text-xs leading-relaxed text-fg-3">{t('firewall.bruteForceHint')}</p>
            </div>
          </Card>

          <Card eyebrow={`${t('firewall.web')} · ${ports.http}, ${ports.https}/TCP`} title={t('firewall.webTitle')}>
            <div className="flex flex-col gap-5">
              <Notice tone={lockOut ? 'danger' : 'warn'} icon={<TriangleAlert size={18} />}>
                <span className="font-medium">{lockOut ? t('firewall.webLockOut') : t('firewall.webWarnTitle')}</span>
                <span className="text-fg-2">{t('firewall.webWarn')}</span>
                {clientIp && <span className="text-fg-2">{t('firewall.yourIp')} <code className="font-mono text-[13px] text-fg">{clientIp}</code></span>}
              </Notice>
              <SourceList label={t('firewall.sources')} emptyText={t('firewall.fromAnywhere')} value={form.web.sources}
                onChange={(v) => set({ web: { sources: v } })} issues={listIssues(issues, 'web.sources', form.web.sources.length)}
                extra={clientIp && isCidr(clientIp) && !form.web.sources.includes(clientIp) && (
                  <Button type="button" variant="ghost" onClick={() => set({ web: { sources: [...form.web.sources, clientIp] } })}>
                    <UserRound size={16} /> {t('firewall.addMyIp')}
                  </Button>
                )} />
            </div>
          </Card>

          <Card title={t('firewall.viewersTitle')}>
            <div className="flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                <Toggle checked={form.webrtc.open} onChange={(v) => set({ webrtc: { open: v } })} label={t('firewall.webrtcOpen', { port: ports.webrtc })} />
                <p className="pl-14 text-xs leading-relaxed text-fg-3">{t('firewall.webrtcHint')}</p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Toggle checked={form.icmp} onChange={(v) => set({ icmp: v })} label={t('firewall.icmp')} />
                <p className="pl-14 text-xs leading-relaxed text-fg-3">{t('firewall.icmpHint')}</p>
              </div>
            </div>
          </Card>

          <Card title={t('firewall.blockedTitle')}
            actions={<Button disabled={form.blocked.length >= LIMITS.entries} onClick={() => setEditBlocked({ id: '', cidr: '', note: '' })}><Ban size={16} /> {t('firewall.addBlocked')}</Button>}>
            <p className="-mt-2 mb-4 text-sm leading-relaxed text-fg-2">{t('firewall.blockedText')}</p>
            <EntryTable
              empty={t('firewall.blockedEmpty')}
              cols={[t('firewall.address'), t('firewall.note')]}
              rows={form.blocked.map((b, i) => ({
                id: b.id,
                cells: [<span className="font-mono text-[13px]">{b.cidr}</span>, <span className="text-fg-3">{b.note || '—'}</span>],
                error: issueText(issues[`blocked.${i}.cidr`] ?? issues[`blocked.${i}.note`]),
                label: b.cidr,
                onEdit: () => setEditBlocked(b),
                onDelete: () => set({ blocked: form.blocked.filter((x) => x.id !== b.id) }),
              }))} />
          </Card>
        </div>

        <Card title={t('firewall.rulesTitle')}
          actions={<Button disabled={form.rules.length >= LIMITS.entries} onClick={() => setEditRule({ id: '', name: '', action: 'allow', protocol: 'tcp', ports: '', sources: [], enabled: true })}><Plus size={16} /> {t('firewall.addRule')}</Button>}>
          <p className="-mt-2 mb-4 max-w-3xl text-sm leading-relaxed text-fg-2">{t('firewall.rulesText')}</p>
          {form.rules.length === 0 ? (
            <p className="rounded-xl border border-dashed border-line px-4 py-5 text-sm text-fg-3">{t('firewall.rulesEmpty')}</p>
          ) : (
            <div className="-mx-5 overflow-x-auto border-t border-line sm:-mx-6">
              <table className="w-full min-w-[680px] text-left text-sm">
                <caption className="sr-only">{t('firewall.rulesTitle')}</caption>
                <thead className="border-b border-line">
                  <tr className="eyebrow">
                    <th scope="col" className="px-5 py-3 font-normal sm:px-6"><span className="sr-only">{t('common.enabled')}</span></th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('common.name')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('firewall.action')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('firewall.port')}</th>
                    <th scope="col" className="px-3 py-3 font-normal">{t('firewall.sources')}</th>
                    <th scope="col" className="px-5 py-3 font-normal sm:px-6"><span className="sr-only">{t('common.actions')}</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {form.rules.map((r, i) => {
                    const err = issueText(issues[`rules.${i}.ports`] ?? issues[`rules.${i}.name`] ?? Object.entries(issues).find(([k]) => k.startsWith(`rules.${i}.sources`))?.[1]);
                    return (
                      <tr key={r.id} className={clsx(!r.enabled && 'text-fg-3')}>
                        <td className="px-5 py-2.5 sm:px-6">
                          <Toggle checked={r.enabled} onChange={(v) => set({ rules: form.rules.map((x) => (x.id === r.id ? { ...x, enabled: v } : x)) })}
                            label={<span className="sr-only">{t('firewall.ruleEnabled', { name: r.name })}</span>} />
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="font-medium">{r.name}</span>
                          {err && <span className="mt-0.5 block text-xs text-danger">{err}</span>}
                        </td>
                        <td className="px-3 py-2.5"><Badge tone={r.action === 'allow' ? 'ok' : 'danger'}>{t(`firewall.action_${r.action}`)}</Badge></td>
                        <td className="px-3 py-2.5 font-mono text-xs">{r.ports}<span className="text-fg-3">/{r.protocol === 'both' ? 'TCP+UDP' : r.protocol.toUpperCase()}</span></td>
                        <td className="px-3 py-2.5 font-mono text-xs text-fg-2">{r.sources.length ? r.sources.join(', ') : <span className="font-sans text-fg-3">{t('firewall.fromAnywhere')}</span>}</td>
                        <td className="px-5 py-2.5 sm:px-6"><RowActions label={r.name} onEdit={() => setEditRule(r)} onDelete={() => set({ rules: form.rules.filter((x) => x.id !== r.id) })} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {/* Save bar: saving is separate from applying */}
      {(dirty || save.ok || save.error) ? (
        <div className="sticky bottom-4 z-20 mt-6">
          <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-3 rounded-2xl border border-line-strong bg-surface/95 p-3 pl-5 shadow-[var(--rs-shadow)] backdrop-blur">
            <div className="flex min-w-0 flex-1 basis-56 flex-col" aria-live="polite">
              {save.ok && !dirty ? (
                <span className="flex items-center gap-1.5 text-sm text-ok"><CheckCircle2 size={16} /> {t('firewall.savedApplyNext')}</span>
              ) : (
                <>
                  <span className="text-sm font-medium">{issueCount ? t('firewall.issues', { count: issueCount }) : t('firewall.unsavedBar')}</span>
                  <span className="text-xs text-fg-3">{t('firewall.unsavedHint')}</span>
                </>
              )}
            </div>
            {dirty && (
              <div className="flex gap-2">
                <Button variant="ghost" onClick={() => { setForm(saved); setServerIssues({}); setSave({}); }}>{t('firewall.discard')}</Button>
                <Button className="border-accent/50 text-accent" disabled={issueCount > 0} loading={save.busy} onClick={doSave}>{t('common.save')}</Button>
              </div>
            )}
            {save.error ? <div className="w-full"><ErrorText error={save.error} /></div> : null}
            {Object.keys(serverIssues).length > 0 && (
              <ul className="w-full list-disc pl-5 text-xs text-danger">
                {Object.entries(serverIssues).map(([path, msg]) => <li key={path}><code className="font-mono">{path}</code>: {issueText(msg)}</li>)}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      {/* Apply flow */}
      <Modal open={!!flow && !(flow.step === 'waiting' && flowHidden)} onClose={closeFlow}
        title={flow?.step === 'lockout' ? t('firewall.lockoutTitle') : flow?.step === 'done' ? t('firewall.doneTitle') : flow?.step === 'rolledBack' ? t('firewall.rolledBackTitle') : flow?.step === 'waiting' ? t('firewall.waitingTitle') : flow && !flow.enabled ? t('firewall.turnOff') : active ? t('firewall.apply') : t('firewall.turnOn')}>
        {flow?.step === 'confirm' && (
          <>
            <p className="text-sm leading-relaxed text-fg-2">{flow.enabled ? t('firewall.applyText') : t('firewall.turnOffText')}</p>
            <p className="flex items-start gap-2.5 rounded-xl border border-line bg-bg px-3.5 py-3 text-sm leading-relaxed text-fg-2">
              <ShieldCheck size={16} className="mt-0.5 shrink-0 text-accent" /> {t('firewall.rollbackExplain', { seconds: ROLLBACK_SECONDS })}
            </p>
            {flow.enabled && st?.otherFirewall && <p className="text-sm text-warn">{t('firewall.otherFirewall', { name: st.otherFirewall })}</p>}
            <ErrorText error={flowError} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={closeFlow}>{t('common.cancel')}</Button>
              <Button variant={flow.enabled ? 'primary' : 'danger'} loading={applying} onClick={() => doApply(flow.enabled, false)}>
                {flow.enabled ? (active ? t('firewall.apply') : t('firewall.turnOn')) : t('firewall.turnOff')}
              </Button>
            </div>
          </>
        )}
        {flow?.step === 'lockout' && (
          <>
            <div className="flex items-start gap-3 rounded-xl border border-danger/50 bg-danger/10 p-4 text-sm leading-relaxed">
              <TriangleAlert size={18} className="mt-0.5 shrink-0 text-danger" />
              <span className="flex flex-col gap-1">
                <span className="font-medium text-danger">{t('firewall.lockoutLead', { ip: clientIp })}</span>
                <span className="text-fg-2">{t('firewall.lockoutText', { seconds: ROLLBACK_SECONDS })}</span>
              </span>
            </div>
            <ErrorText error={flowError} />
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={closeFlow}>{t('common.cancel')}</Button>
              <Button variant="danger" loading={applying} onClick={() => doApply(flow.enabled, true)}>{t('firewall.lockoutForce')}</Button>
            </div>
          </>
        )}
        {flow?.step === 'waiting' && (
          <>
            <div className="flex flex-col items-center gap-4 text-center sm:flex-row sm:text-left">
              <CountdownRing seconds={seconds} total={flow.total} />
              <div className="flex flex-col gap-1.5" aria-live="polite">
                <span className="font-medium">{t('firewall.waitingLead')}</span>
                <span className="text-sm leading-relaxed text-fg-2">{t('firewall.waitingText', { seconds: ROLLBACK_SECONDS })}</span>
              </div>
            </div>
            <span className="sr-only" role="timer" aria-live="off">{t('firewall.secondsLeft', { count: Math.ceil(seconds) })}</span>
            <div className="flex justify-end"><Button variant="ghost" onClick={closeFlow}>{t('firewall.hide')}</Button></div>
          </>
        )}
        {flow?.step === 'done' && (
          <>
            <p className="flex items-start gap-2.5 text-sm leading-relaxed text-fg-2"><CheckCircle2 size={18} className="mt-0.5 shrink-0 text-ok" /> {flow.enabled ? t('firewall.doneText') : t('firewall.doneOffText')}</p>
            <div className="flex justify-end"><Button onClick={closeFlow}>{t('common.done')}</Button></div>
          </>
        )}
        {flow?.step === 'rolledBack' && (
          <>
            <p className="text-sm leading-relaxed text-fg-2">{t('firewall.rolledBackText')}</p>
            <div className="flex justify-end"><Button onClick={closeFlow}>{t('common.close')}</Button></div>
          </>
        )}
      </Modal>

      <TrustedModal value={editTrusted} onClose={() => setEditTrusted(null)}
        onSave={(v) => { set({ trusted: v.id && form.trusted.some((x) => x.id === v.id) ? form.trusted.map((x) => (x.id === v.id ? v : x)) : [...form.trusted, { ...v, id: newId() }] }); setEditTrusted(null); }} />
      <BlockedModal value={editBlocked} onClose={() => setEditBlocked(null)}
        onSave={(v) => { set({ blocked: v.id && form.blocked.some((x) => x.id === v.id) ? form.blocked.map((x) => (x.id === v.id ? v : x)) : [...form.blocked, { ...v, id: newId() }] }); setEditBlocked(null); }} />
      <RuleModal value={editRule} ports={ports} onClose={() => setEditRule(null)}
        onSave={(v) => { set({ rules: v.id && form.rules.some((x) => x.id === v.id) ? form.rules.map((x) => (x.id === v.id ? v : x)) : [...form.rules, { ...v, id: newId() }] }); setEditRule(null); }} />
    </div>
  );
}

/** Turns a server issue into one of our codes where the field says what went wrong; else keeps its message. */
function issueCode(path: string, message: string) {
  const parts = path.split('.');
  const last = parts[parts.length - 1] ?? '';
  if (last === 'cidr' || (/^\d+$/.test(last) && parts[parts.length - 2] === 'sources')) return 'cidr';
  if (last === 'ports') return 'ports';
  if (last === 'note') return 'note_long';
  return message;
}

function listIssues(issues: Record<string, string>, path: string, n: number) {
  const out: Record<number, string | undefined> = {};
  for (let i = 0; i < n; i++) if (issues[`${path}.${i}`]) out[i] = issues[`${path}.${i}`];
  return out;
}

function RowActions({ label, onEdit, onDelete }: { label: string; onEdit: () => void; onDelete: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex justify-end gap-1">
      <button type="button" onClick={onEdit} aria-label={t('firewall.editItem', { name: label })} title={t('common.edit')} className="flex size-9 items-center justify-center rounded-lg text-fg-3 hover:bg-surface-2 hover:text-fg"><Pencil size={15} /></button>
      <button type="button" onClick={onDelete} aria-label={t('firewall.deleteItem', { name: label })} title={t('common.delete')} className="flex size-9 items-center justify-center rounded-lg text-fg-3 hover:bg-danger/10 hover:text-danger"><Trash2 size={15} /></button>
    </div>
  );
}

function EntryTable({ cols, rows, empty }: {
  cols: string[]; empty: string;
  rows: { id: string; cells: ReactNode[]; error?: string; label: string; onEdit: () => void; onDelete: () => void }[];
}) {
  const { t } = useTranslation();
  if (!rows.length) return <p className="rounded-xl border border-dashed border-line px-4 py-5 text-sm text-fg-3">{empty}</p>;
  return (
    <div className="-mx-5 overflow-x-auto border-t border-line sm:-mx-6">
      <table className="w-full min-w-[440px] text-left text-sm">
        <thead className="border-b border-line">
          <tr className="eyebrow">
            {cols.map((c, i) => <th key={c} scope="col" className={clsx('py-3 font-normal', i === 0 ? 'px-5 sm:px-6' : 'px-3')}>{c}</th>)}
            <th scope="col" className="px-5 py-3 sm:px-6"><span className="sr-only">{t('common.actions')}</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((r) => (
            <tr key={r.id}>
              {r.cells.map((c, i) => (
                <td key={i} className={clsx('py-2.5', i === 0 ? 'px-5 sm:px-6' : 'px-3')}>
                  {c}
                  {i === 0 && r.error && <span className="mt-0.5 block text-xs text-danger">{r.error}</span>}
                </td>
              ))}
              <td className="px-5 py-2.5 sm:px-6"><RowActions label={r.label} onEdit={r.onEdit} onDelete={r.onDelete} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function useEditor<T>(value: T | null) {
  const [v, setV] = useState<T | null>(value);
  const [tried, setTried] = useState(false);
  useEffect(() => { setV(value); setTried(false); }, [value]);
  return { v, setV, tried, setTried };
}

function TrustedModal({ value, onClose, onSave }: { value: TrustedServer | null; onClose: () => void; onSave: (v: TrustedServer) => void }) {
  const { t } = useTranslation();
  const issueText = useIssueText();
  const { v, setV, tried, setTried } = useEditor(value);
  if (!v) return <Modal open={false} onClose={onClose} title=""><span /></Modal>;
  const errs = {
    name: !v.name.trim() ? 'required' : v.name.length > LIMITS.name ? 'name_long' : undefined,
    cidr: !isCidr(v.cidr) ? 'cidr' : undefined,
    note: v.note.length > LIMITS.note ? 'note_long' : undefined,
  };
  const valid = !errs.name && !errs.cidr && !errs.note;
  return (
    <Modal open onClose={onClose} title={value?.id ? t('firewall.editTrusted') : t('firewall.addTrusted')}>
      <form noValidate className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); setTried(true); if (valid) onSave({ ...v, name: v.name.trim(), cidr: v.cidr.trim(), note: v.note.trim() }); }}>
        <Field label={t('common.name')}>{(id) => <>
          <Input id={id} value={v.name} maxLength={LIMITS.name + 10} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder={t('firewall.trustedNamePlaceholder')} aria-invalid={tried && !!errs.name} autoFocus />
          {tried && <InlineError>{issueText(errs.name)}</InlineError>}
        </>}</Field>
        <Field label={t('firewall.address')} hint={t('firewall.addressHint')}>{(id) => <>
          <Input id={id} value={v.cidr} onChange={(e) => setV({ ...v, cidr: e.target.value })} placeholder="203.0.113.10" className="font-mono text-sm" spellCheck={false} aria-invalid={tried && !!errs.cidr} />
          {tried && <InlineError>{issueText(errs.cidr)}</InlineError>}
        </>}</Field>
        <Field label={`${t('firewall.note')} (${t('common.optional')})`}>{(id) => <>
          <Input id={id} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} aria-invalid={tried && !!errs.note} />
          {tried && <InlineError>{issueText(errs.note)}</InlineError>}
        </>}</Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary"><Server size={16} /> {value?.id ? t('common.save') : t('firewall.addTrusted')}</Button>
        </div>
      </form>
    </Modal>
  );
}

function BlockedModal({ value, onClose, onSave }: { value: BlockedAddress | null; onClose: () => void; onSave: (v: BlockedAddress) => void }) {
  const { t } = useTranslation();
  const issueText = useIssueText();
  const { v, setV, tried, setTried } = useEditor(value);
  if (!v) return <Modal open={false} onClose={onClose} title=""><span /></Modal>;
  const errs = { cidr: !isCidr(v.cidr) ? 'cidr' : undefined, note: v.note.length > LIMITS.note ? 'note_long' : undefined };
  const valid = !errs.cidr && !errs.note;
  return (
    <Modal open onClose={onClose} title={value?.id ? t('firewall.editBlocked') : t('firewall.addBlocked')}>
      <form noValidate className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); setTried(true); if (valid) onSave({ ...v, cidr: v.cidr.trim(), note: v.note.trim() }); }}>
        <Field label={t('firewall.address')} hint={t('firewall.addressHint')}>{(id) => <>
          <Input id={id} value={v.cidr} onChange={(e) => setV({ ...v, cidr: e.target.value })} placeholder="198.51.100.0/24" className="font-mono text-sm" spellCheck={false} aria-invalid={tried && !!errs.cidr} autoFocus />
          {tried && <InlineError>{issueText(errs.cidr)}</InlineError>}
        </>}</Field>
        <Field label={`${t('firewall.note')} (${t('common.optional')})`}>{(id) => <>
          <Input id={id} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} aria-invalid={tried && !!errs.note} />
          {tried && <InlineError>{issueText(errs.note)}</InlineError>}
        </>}</Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary"><Ban size={16} /> {value?.id ? t('common.save') : t('firewall.addBlocked')}</Button>
        </div>
      </form>
    </Modal>
  );
}

function RuleModal({ value, ports, onClose, onSave }: { value: CustomRule | null; ports: FirewallPorts; onClose: () => void; onSave: (v: CustomRule) => void }) {
  const { t } = useTranslation();
  const issueText = useIssueText();
  const { v, setV, tried, setTried } = useEditor(value);
  if (!v) return <Modal open={false} onClose={onClose} title=""><span /></Modal>;
  const errs = {
    name: !v.name.trim() ? 'required' : v.name.length > LIMITS.name ? 'name_long' : undefined,
    ports: !isPorts(v.ports) ? 'ports' : v.action === 'deny' && hitsReserved(v.ports, ports) ? 'port_reserved' : undefined,
  };
  const valid = !errs.name && !errs.ports;
  return (
    <Modal wide open onClose={onClose} title={value?.id ? t('firewall.editRule') : t('firewall.addRule')}>
      <form noValidate className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); setTried(true); if (valid) onSave({ ...v, name: v.name.trim(), ports: v.ports.trim() }); }}>
        <Field label={t('common.name')}>{(id) => <>
          <Input id={id} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder={t('firewall.ruleNamePlaceholder')} aria-invalid={tried && !!errs.name} autoFocus />
          {tried && <InlineError>{issueText(errs.name)}</InlineError>}
        </>}</Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-fg-2">{t('firewall.action')}</span>
          <Segmented label={t('firewall.action')} value={v.action} onChange={(a) => setV({ ...v, action: a })}
            options={[{ key: 'allow', label: t('firewall.action_allow') }, { key: 'deny', label: t('firewall.action_deny') }]} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('firewall.protocol')}>{(id) => (
            <Select id={id} value={v.protocol} onChange={(e) => setV({ ...v, protocol: e.target.value as CustomRule['protocol'] })}>
              <option value="tcp">TCP</option><option value="udp">UDP</option><option value="both">{t('firewall.protocolBoth')}</option>
            </Select>
          )}</Field>
          <Field label={t('firewall.port')} hint={t('firewall.portHint')}>{(id) => <>
            <Input id={id} value={v.ports} inputMode="numeric" onChange={(e) => setV({ ...v, ports: e.target.value })} placeholder="9100 / 9100-9110" className="font-mono text-sm" aria-invalid={tried && !!errs.ports} />
            {(tried || errs.ports === 'port_reserved') && <InlineError>{issueText(errs.ports)}</InlineError>}
          </>}</Field>
        </div>
        <SourceList label={t('firewall.sources')} emptyText={t('firewall.fromAnywhere')} value={v.sources} onChange={(s) => setV({ ...v, sources: s })} />
        <Toggle checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e })} label={t('firewall.ruleOn')} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary">{value?.id ? t('common.save') : t('firewall.addRule')}</Button>
        </div>
      </form>
    </Modal>
  );
}
