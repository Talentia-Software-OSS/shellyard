import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { LaunchersImportResult } from '../../shared/types.js';
import { api } from '../api.js';
import { useEscape } from '../escape.js';
import { previewLaunchers } from '../launchers-file.js';
import { refreshMeta, useStore } from '../store.js';

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The question before launchers are imported from a file: how many it holds, and whether those
 * already here are replaced (by default they are kept). Then what was done.
 */
export function LaunchersImportDialog({ fileName, doc, onClose }: { fileName: string; doc: unknown; onClose: () => void }): React.JSX.Element {
  const { meta } = useStore();
  // Counted once: after the import the launchers of the file are all "already here".
  const [preview] = useState(() => previewLaunchers(doc, meta.saved, meta.profiles));
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(preview ? null : 'This is not a ShellYard launchers file.');
  const [result, setResult] = useState<LaunchersImportResult | null>(null);

  useEscape(onClose);

  const run = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.importLaunchers(doc, replace ? 'replace' : 'merge'));
      await refreshMeta();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    // Over the whole page, as the Sounds dialog is; keys and clicks stay in the dialog.
    <div
      className="overlay"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog" role="dialog" aria-label="Import launchers">
        <h2>Import launchers</h2>
        <p className="hint command">{fileName}</p>

        {preview && !result && (
          <>
            <p>
              {plural(preview.total, 'launcher', 'launchers')} in this file
              {preview.existing > 0 ? `, ${preview.existing} of them already here.` : ', all new here.'}
            </p>
            {preview.existing > 0 && (
              <label className="check">
                <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                <span>Replace the launchers already here with those of the file</span>
              </label>
            )}
            {replace && preview.changed.length > 0 && (
              // What a replace would run instead, read before it is done; these lose their
              // environment variables of here, which were set for the command they ran.
              <div className="hint" role="note" style={{ maxHeight: '12em', overflowY: 'auto' }}>
                <p>
                  {plural(preview.changed.length, 'launcher', 'launchers')} would run another command, and lose the environment variables set here:
                </p>
                <ul>
                  {preview.changed.map((c, i) => (
                    <li key={i}>
                      <strong>{c.name}</strong>: <code className="command">{c.before || '(none)'}</code> → <code className="command">{c.after || '(none)'}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {replace && <p className="hint">Built-in launchers keep the command they run here; only how they look is taken from the file.</p>}
            <p className="hint">Launchers run the commands written in them: import only files you trust.</p>
          </>
        )}

        {result && (
          <p role="status">
            {plural(result.added, 'launcher', 'launchers')} added, {result.replaced} replaced, {result.skipped} kept as they were
            {result.invalid > 0 ? `; ${plural(result.invalid, 'entry', 'entries')} of the file could not be used.` : '.'}
          </p>
        )}

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <div className="dialog-buttons">
          {result || !preview ? (
            <button type="button" className="primary" onClick={onClose} autoFocus>
              Close
            </button>
          ) : (
            <>
              <button type="button" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="primary" disabled={busy} onClick={() => void run()} autoFocus>
                Import
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
