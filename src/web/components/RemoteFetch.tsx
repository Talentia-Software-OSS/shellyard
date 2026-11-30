import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteBranch } from '../../shared/types.js';
import { api } from '../api.js';

export interface RemoteBranches {
  /** As last fetched; null until they are first read. */
  branches: RemoteBranch[] | null;
  fetching: boolean;
  /** Why the last fetch failed: the branches shown are then those of an earlier fetch. */
  error: string | null;
  fetch: () => void;
}

/**
 * The remote branches of the repository `folder` is in: those already known at once, then those
 * of a fetch made on opening (again with `fetch`). Off for an empty folder.
 */
export function useRemoteBranches(folder: string): RemoteBranches {
  const [branches, setBranches] = useState<RemoteBranch[] | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const fetched = useRef(false);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const fetch = useCallback((): void => {
    if (!folder) return;
    setFetching(true);
    setError(null);
    api
      .fetchRemotes(folder)
      .then((list) => {
        fetched.current = true;
        if (live.current) setBranches(list);
      })
      .catch((e: unknown) => live.current && setError((e as Error).message))
      .finally(() => live.current && setFetching(false));
  }, [folder]);

  useEffect(() => {
    if (!folder) return;
    fetched.current = false;
    setBranches(null);
    api
      .remoteBranches(folder)
      // The fetch may have answered first: its list is the newer one.
      .then((list) => live.current && !fetched.current && setBranches(list))
      .catch(() => live.current && !fetched.current && setBranches([]));
    fetch();
  }, [folder, fetch]);

  return { branches, fetching, error, fetch };
}

/** What the last fetch of the remotes gave, and a button to fetch again. */
export function RemoteFetchStatus({ remote }: { remote: RemoteBranches }): React.JSX.Element {
  return (
    <div className="remote-fetch" role="status">
      <span className="hint">
        {remote.fetching
          ? 'Fetching the remote branches…'
          : remote.error
            ? 'Could not fetch the remotes; their branches are those of the last fetch.'
            : 'Remote branches are up to date.'}
      </span>
      <button type="button" onClick={remote.fetch} disabled={remote.fetching} title="Fetch every remote again">
        ↻ Fetch
      </button>
      {remote.error && <span className="remote-fetch-error">{remote.error}</span>}
    </div>
  );
}
