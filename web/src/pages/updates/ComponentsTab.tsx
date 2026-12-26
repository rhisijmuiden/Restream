import { useTranslation } from 'react-i18next';
import type { OsInfo } from '../../lib/system';
import { Badge, Card } from '../../components/ui';

const order = ['restream', 'node', 'mediamtx', 'ffmpeg', 'postgres', 'nginx'];
const names: Record<string, string> = {
  restream: 'Restream', node: 'Node.js', mediamtx: 'MediaMTX', ffmpeg: 'FFmpeg', postgres: 'PostgreSQL', nginx: 'nginx',
};

export function ComponentsTab({ os, loading, onOpenRestream }: { os: OsInfo | undefined; loading: boolean; onOpenRestream: () => void }) {
  const { t } = useTranslation();
  if (!os) return loading ? null : <p className="text-sm text-fg-3">—</p>;
  const list = [...os.components].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return (
    <Card title={t('system.componentsTitle')}>
      <p className="-mt-2 mb-5 max-w-2xl text-sm leading-relaxed text-fg-2">{t('system.componentsText')}</p>
      <ul className="-mx-5 divide-y divide-line border-t border-line sm:-mx-6">
        {list.map((c) => {
          const status = !c.version ? 'missing' : c.id === 'restream' ? 'restream' : c.latest === null ? 'system' : c.latest === c.version ? 'ok' : 'differs';
          return (
            <li key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_9rem_12rem] sm:px-6">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">{names[c.id] ?? c.id}</span>
                <span className="text-xs leading-relaxed text-fg-3">{t(`system.comp_${c.id}`, { defaultValue: '' })}</span>
              </div>
              <span className="text-right font-mono text-[13px] text-fg sm:text-left">{c.version ?? '—'}</span>
              <span className="col-span-2 sm:col-span-1 sm:text-right">
                {status === 'ok' && <Badge tone="ok" dot>{t('system.compOk')}</Badge>}
                {status === 'system' && <Badge>{t('system.compSystem')}</Badge>}
                {status === 'restream' && (
                  <button type="button" onClick={onOpenRestream} className="rounded-full text-xs text-accent hover:underline">{t('system.compRestream')}</button>
                )}
                {status === 'differs' && <Badge tone="warn" dot>{t(c.id === 'restream' ? 'system.compUpdate' : 'system.compPinned', { latest: c.latest })}</Badge>}
                {status === 'missing' && <Badge tone="danger" dot>{t('system.compMissing')}</Badge>}
              </span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
