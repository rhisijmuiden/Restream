import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { clsx } from 'clsx';
import { Plus, X } from 'lucide-react';
import { isCidr, LIMITS } from '../lib/system';
import { Button, inputClass } from './ui';

/** Error text for a validation code from `validateFirewall` (or a raw server message). */
export function useIssueText() {
  const { t, i18n } = useTranslation();
  return (code: string | undefined) => {
    if (!code) return undefined;
    const key = `firewall.err_${code}`;
    return i18n.exists(key) ? t(key, { name: LIMITS.name, note: LIMITS.note, entries: LIMITS.entries }) : code;
  };
}

export function InlineError({ id, children }: { id?: string; children: ReactNode }) {
  if (!children) return null;
  return <p id={id} role="alert" className="text-xs leading-relaxed text-danger">{children}</p>;
}

/**
 * A list of IP addresses and CIDR prefixes as removable chips, with an input to add one.
 * An empty list means "from anywhere"; the caller supplies that wording.
 */
export function SourceList({ value, onChange, label, emptyText, issues = {}, disabled, extra }: {
  value: string[]; onChange: (v: string[]) => void; label: string; emptyText: string;
  issues?: Record<number, string | undefined>; disabled?: boolean; extra?: ReactNode;
}) {
  const { t } = useTranslation();
  const issueText = useIssueText();
  const id = useId();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  function add() {
    const v = draft.trim();
    if (!v) return;
    if (!isCidr(v)) { setError(issueText('cidr')!); return; }
    if (value.includes(v)) { setError(t('firewall.err_duplicate')); return; }
    if (value.length >= LIMITS.entries) { setError(issueText('too_many')!); return; }
    onChange([...value, v]);
    setDraft(''); setError(null);
  }

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-[13px] font-medium text-fg-2">{label}</label>
      <ul className="flex min-h-9 flex-wrap items-center gap-1.5" aria-label={label}>
        {value.length === 0 && <li className="text-sm text-fg-3">{emptyText}</li>}
        {value.map((s, i) => (
          <li key={s} className={clsx('inline-flex items-center gap-1 rounded-lg border py-0.5 pr-0.5 pl-2.5 font-mono text-xs', issues[i] ? 'border-danger/60 text-danger' : 'border-line bg-bg text-fg')}>
            {s}
            <button type="button" disabled={disabled} onClick={() => onChange(value.filter((x) => x !== s))}
              aria-label={t('firewall.removeSource', { source: s })}
              className="rounded-md p-1 text-fg-3 hover:bg-surface-2 hover:text-fg disabled:opacity-50">
              <X size={12} />
            </button>
          </li>
        ))}
      </ul>
      {Object.values(issues).filter(Boolean).map((m, i) => <InlineError key={i}>{issueText(m)}</InlineError>)}
      <div className="flex flex-wrap gap-2">
        <input
          id={id} value={draft} disabled={disabled} placeholder={t('firewall.sourcePlaceholder')} autoComplete="off" spellCheck={false}
          aria-invalid={!!error} aria-describedby={error ? `${id}-err` : undefined}
          onChange={(e) => { setDraft(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
          className={clsx(inputClass, 'min-w-0 flex-1 basis-48 font-mono text-sm', error && 'border-danger')}
        />
        <Button type="button" disabled={disabled || !draft.trim()} onClick={add}><Plus size={16} /> {t('firewall.add')}</Button>
        {extra}
      </div>
      <InlineError id={`${id}-err`}>{error}</InlineError>
    </div>
  );
}

/** Two or three options as a segmented radio group (the style of the backup protocol switch). */
export function Segmented<K extends string>({ value, onChange, options, label, disabled }: {
  value: K; onChange: (k: K) => void; options: { key: K; label: ReactNode }[]; label: string; disabled?: boolean;
}) {
  function onKey(e: KeyboardEvent, i: number) {
    const n = options.length;
    const to = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? (i + 1) % n : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (i - 1 + n) % n : -1;
    if (to < 0) return;
    e.preventDefault();
    onChange(options[to]!.key);
    const group = (e.currentTarget as HTMLElement).parentElement;
    (group?.children[to] as HTMLElement | undefined)?.focus();
  }
  return (
    <div role="radiogroup" aria-label={label} className={clsx('grid gap-1 rounded-xl border border-line bg-bg p-1', options.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
      {options.map((o, i) => (
        <button key={o.key} type="button" role="radio" aria-checked={value === o.key} tabIndex={value === o.key ? 0 : -1} disabled={disabled}
          onClick={() => onChange(o.key)} onKeyDown={(e) => onKey(e, i)}
          className={clsx('min-h-10 rounded-lg px-2.5 py-1.5 text-sm leading-snug transition-colors disabled:opacity-50',
            value === o.key ? 'bg-surface-2 text-fg shadow-[inset_0_-2px_0_var(--rs-accent)]' : 'text-fg-3 hover:text-fg-2')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A small countdown ring for the firewall rollback window. */
export function CountdownRing({ seconds, total }: { seconds: number; total: number }) {
  const r = 42;
  const c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, seconds / total));
  return (
    <div className="relative size-28 shrink-0">
      <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden>
        <circle cx="50" cy="50" r={r} fill="none" stroke="var(--rs-border)" strokeWidth="6" />
        <circle cx="50" cy="50" r={r} fill="none" stroke="var(--rs-accent)" strokeWidth="6" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - frac)} className="transition-[stroke-dashoffset] duration-1000 ease-linear motion-reduce:transition-none" />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center font-display text-3xl font-semibold tabular-nums">{Math.ceil(seconds)}</span>
    </div>
  );
}
