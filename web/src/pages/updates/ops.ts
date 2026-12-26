import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { opsActive, securityKey, useOs, type OpsRequest, type OsInfo } from '../../lib/system';

export interface OpsRunner {
  os: ReturnType<typeof useOs>;
  data: OsInfo | undefined;
  /** The id of the request this page sent and is following, until the helper reports it finished. */
  sentId: string | null;
  /** Our request was sent but status.json does not show it yet. */
  waiting: boolean;
  /** Our request or any other helper action is queued or running: no new action can start. */
  busy: boolean;
  error: unknown;
  setError: (e: unknown) => void;
  run: (fn: () => Promise<OpsRequest>) => Promise<string | null>;
}

/**
 * Runs a helper action and follows it: every request answers with its id and status.json carries the same id,
 * so the page knows when *its* request finished.
 */
export function useOpsRunner(): OpsRunner {
  const qc = useQueryClient();
  const [sentId, setSentId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const os = useOs(sentId !== null);
  const st = os.data?.status;
  const ours = !!sentId && st?.id === sentId;
  const waiting = !!sentId && !ours;

  useEffect(() => {
    if (ours && (st?.state === 'success' || st?.state === 'failed')) {
      setSentId(null);
      void qc.invalidateQueries({ queryKey: securityKey });
    }
  }, [ours, st?.state, qc]);

  async function run(fn: () => Promise<OpsRequest>) {
    setError(null);
    try {
      const res = await fn();
      setSentId(res.id);
      void os.refetch();
      return res.id;
    } catch (err) {
      setError(err);
      return null;
    }
  }

  return { os, data: os.data, sentId, waiting, busy: waiting || opsActive(st), error, setError, run };
}
