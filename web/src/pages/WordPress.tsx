import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { clsx } from 'clsx';
import { Blocks, Download, KeyRound, PlugZap, RefreshCw, Settings2, TriangleAlert, Upload } from 'lucide-react';
import { api } from '../lib/api';
import { useMe } from '../lib/auth';
import { useStreams } from '../lib/streams';
import { Badge, Button, Card, CopyButton, ErrorText, Field, Input, PageHeader, Select, Toggle, inputClass } from '../components/ui';

interface PluginInfo { version: string; download_url: string; requires: string; requires_php: string }
type Offline = 'message' | 'image' | 'hide';

const zipUrl = '/wordpress/restream-live.zip';

/** Download page for the WordPress plugin plus a shortcode builder per stream. */
export function WordPress() {
  const { t } = useTranslation();
  const role = useMe().data!.user!.role;
  const canOperate = role !== 'viewer';
  const info = useQuery({
    queryKey: ['wordpress-plugin'],
    queryFn: async () => {
      const r = await fetch('/wordpress/restream-live.json', { credentials: 'same-origin' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()) as PluginInfo;
    },
    staleTime: 60_000,
  });
  const streams = useStreams();
  const list = streams.data?.streams ?? [];

  const [streamId, setStreamId] = useState('');
  const s = list.find((x) => x.id === streamId) ?? list[0];
  const [offline, setOffline] = useState<Offline>('message');
  const [message, setMessage] = useState('');
  const [autoplay, setAutoplay] = useState(true);
  const [signed, setSigned] = useState<{ id: string; embed: string } | null>(null);

  const makeLink = useMutation({
    mutationFn: (id: string) => api<{ embed: string }>(`/api/streams/${id}/playback-token`, { method: 'POST', body: { days: null } }),
    onSuccess: (r, id) => setSigned({ id, embed: r.embed }),
  });

  const embed = s ? (s.requireToken ? (signed?.id === s.id ? signed.embed : null) : s.playback.embed) : null;
  const shortcode = useMemo(() => {
    if (!embed) return '';
    const attrs = [`stream="${embed}"`];
    if (offline !== 'message') attrs.push(`offline="${offline}"`);
    if (offline !== 'hide' && message.trim()) attrs.push(`message="${message.trim().replace(/"/g, '&quot;').replace(/[[\]]/g, '')}"`);
    if (!autoplay) attrs.push('autoplay="0"');
    return `[restream_live ${attrs.join(' ')}]`;
  }, [embed, offline, message, autoplay]);

  const steps = [
    { icon: <Download size={18} />, title: t('wordpress.step1'), body: t('wordpress.step1Body') },
    { icon: <Upload size={18} />, title: t('wordpress.step2'), body: t('wordpress.step2Body') },
    { icon: <Settings2 size={18} />, title: t('wordpress.step3'), body: t('wordpress.step3Body') },
    { icon: <Blocks size={18} />, title: t('wordpress.step4'), body: t('wordpress.step4Body') },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader eyebrow={t('nav.broadcast')} title={t('wordpress.title')} subtitle={t('wordpress.subtitle')} />

      <section className="relative overflow-hidden rounded-2xl border border-line bg-surface p-6 sm:p-8">
        <div aria-hidden className="pointer-events-none absolute -top-24 -right-16 size-72 rounded-full bg-accent/10 blur-3xl" />
        <div className="relative flex flex-wrap items-center justify-between gap-6">
          <div className="flex max-w-xl items-start gap-4">
            <span className="grid size-12 shrink-0 place-items-center rounded-xl border border-accent/40 bg-accent/10 text-accent"><PlugZap size={22} /></span>
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-display text-lg font-semibold">Restream Live</h2>
                {info.data && <Badge tone="accent">v{info.data.version}</Badge>}
                {info.data && <Badge>WordPress {info.data.requires}+ · PHP {info.data.requires_php}+</Badge>}
              </div>
              <p className="text-sm leading-relaxed text-fg-2">{t('wordpress.pitch')}</p>
              <p className="flex items-center gap-1.5 text-xs text-fg-3"><RefreshCw size={12} /> {t('wordpress.updates')}</p>
            </div>
          </div>
          <a
            href={zipUrl} download
            className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-ink glow transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <Download size={17} /> {t('wordpress.download')}
          </a>
        </div>
        <ErrorText error={info.error} />
      </section>

      <Card title={t('wordpress.howTitle')}>
        <ol className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {steps.map((st, i) => (
            <li key={i} className="flex flex-col gap-2 rounded-xl border border-line bg-bg/40 p-4">
              <span className="flex items-center gap-2 text-accent">{st.icon}<span className="font-mono text-[11px] tracking-wider text-fg-3">{String(i + 1).padStart(2, '0')}</span></span>
              <span className="text-sm font-medium">{st.title}</span>
              <span className="text-xs leading-relaxed text-fg-3">{st.body}</span>
            </li>
          ))}
        </ol>
      </Card>

      <Card title={t('wordpress.builderTitle')} eyebrow={t('wordpress.builderEyebrow')}>
        {list.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-fg-3">{t('wordpress.noStreams')}</p>
        ) : (
          <div className="grid gap-8 lg:grid-cols-2">
            <div className="flex flex-col gap-4">
              <Field label={t('wordpress.stream')}>
                {(id) => (
                  <Select id={id} value={s?.id ?? ''} onChange={(e) => setStreamId(e.target.value)}>
                    {list.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                  </Select>
                )}
              </Field>
              <Field label={t('wordpress.offline')}>
                {(id) => (
                  <Select id={id} value={offline} onChange={(e) => setOffline(e.target.value as Offline)}>
                    <option value="message">{t('wordpress.offlineMessage')}</option>
                    <option value="hide">{t('wordpress.offlineHide')}</option>
                    <option value="image">{t('wordpress.offlineImage')}</option>
                  </Select>
                )}
              </Field>
              {offline !== 'hide' && (
                <Field label={t('wordpress.message')} hint={t('wordpress.messageHint')}>
                  {(id) => <Input id={id} value={message} maxLength={300} onChange={(e) => setMessage(e.target.value)} placeholder={t('wordpress.messagePlaceholder')} />}
                </Field>
              )}
              <Toggle checked={autoplay} onChange={setAutoplay} label={t('wordpress.autoplay')} />
            </div>

            <div className="flex flex-col gap-3">
              <span className="eyebrow">{t('wordpress.shortcode')}</span>
              {s && !s.playbackEnabled && (
                <p className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/[0.06] p-3 text-xs leading-relaxed text-warn">
                  <TriangleAlert size={15} className="mt-0.5 shrink-0" /> {t('wordpress.playbackOff')}
                </p>
              )}
              {s?.requireToken && !embed && (
                <div className="flex flex-col gap-3 rounded-xl border border-line bg-bg/40 p-4">
                  <span className="flex items-center gap-2 text-sm font-medium"><KeyRound size={15} className="text-accent" /> {t('wordpress.tokenTitle')}</span>
                  <p className="text-xs leading-relaxed text-fg-3">{t('wordpress.tokenBody')}</p>
                  {canOperate
                    ? <Button className="self-start" onClick={() => makeLink.mutate(s.id)} loading={makeLink.isPending}><KeyRound size={15} /> {t('wordpress.tokenCreate')}</Button>
                    : <p className="text-xs text-fg-3">{t('wordpress.tokenAsk')}</p>}
                  <ErrorText error={makeLink.error} />
                </div>
              )}
              {s && s.allowedDomains.length > 0 && (
                <p className="text-xs leading-relaxed text-fg-3">
                  {t('wordpress.domains', { domains: s.allowedDomains.join(', ') })} <Link to="/streams" className="text-accent hover:underline">{t('wordpress.toStreams')}</Link>
                </p>
              )}
              {shortcode && (
                <>
                  <textarea readOnly value={shortcode} rows={4} onFocus={(e) => e.target.select()} className={clsx(inputClass, 'resize-none py-2.5 font-mono text-xs text-fg-2')} />
                  <div className="flex flex-wrap items-center gap-2">
                    <CopyButton value={shortcode} className="border border-line" />
                    <span className="text-xs text-fg-3">{t('wordpress.shortcodeHint')}</span>
                  </div>
                  <div className="flex flex-col gap-1.5 pt-2">
                    <span className="eyebrow">{t('wordpress.embedLink')}</span>
                    <div className="flex items-center gap-1 rounded-xl border border-line bg-bg pl-3">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2">{embed}</code>
                      <CopyButton value={embed!} className="min-h-9 px-3" />
                    </div>
                    <span className="text-xs leading-relaxed text-fg-3">{t('wordpress.embedLinkHint')}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </Card>

      <Card title={t('wordpress.extraTitle')}>
        <ul className="grid gap-3 text-sm sm:grid-cols-2">
          <li className="flex flex-col gap-1 rounded-xl border border-line bg-bg/40 p-4">
            <code className="font-mono text-xs text-accent">[restream_live_only]…[/restream_live_only]</code>
            <span className="text-xs leading-relaxed text-fg-3">{t('wordpress.liveOnly')}</span>
          </li>
          <li className="flex flex-col gap-1 rounded-xl border border-line bg-bg/40 p-4">
            <code className="font-mono text-xs text-accent">[restream_offline_only]…[/restream_offline_only]</code>
            <span className="text-xs leading-relaxed text-fg-3">{t('wordpress.offlineOnly')}</span>
          </li>
        </ul>
      </Card>
    </div>
  );
}
