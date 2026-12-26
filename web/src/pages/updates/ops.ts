import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { securityKey, useOs, type OsInfo } from '../../lib/system';

export interface OpsRunner {
  os: ReturnType<typeof useOs>;
  data: OsInfo | undefined;
  /** A request was sent but the helper has not picked it up yet. */
  waiting: boolean;
  /** Waiting or running: no new action can start. */
  busy: boolean;
  /** The id the helper had before the last request, to recognise when that request finished. */
  sentAfter: string | null | undefined;
  error: unknown;
  setError: (e: unknown) => void;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
}

/**
 * Runs a helper action and follows it: the request goes in, then status.json is polled until the helper
 * reports a new id that is no longer running. The POST returns no id, so the previous id is the marker.
 */
export function useOpsRunner(): OpsRunner {
  const qc = useQueryClient();
  const [sentAfter, setSentAfter] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const os = useOs(sentAfter !== undefined);
  const st = os.data?.status;
  const waiting = sentAfter !== undefined && (st?.id ?? null) === sentAfter;

  useEffect(() => {
    if (sentAfter === undefined || !st) return;
    if ((st.id ?? null) !== sentAfter && st.state !== 'running') {
      setSentAfter(undefined);
      void qc.invalidateQueries({ queryKey: securityKey });
    }
  }, [st, sentAfter, qc]);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    const before = st?.id ?? null;
    try {
      await fn();
      setSentAfter(before);
      void os.refetch();
      return true;
    } catch (err) {
      setError(err);
      return false;
    }
  }

  return { os, data: os.data, waiting, busy: waiting || st?.state === 'running', sentAfter, error, setError, run };
}
