import { useRef, useState } from 'react';
import { api } from '../api.js';
import type { BarLimits, EffectsLevel } from '../effects.js';
import { downloadJson, launchersFileName } from '../launchers-file.js';
import { setBarLimits, setEffects, setPasteWarning, setSound, setTheme, useStore } from '../store.js';
import type { ThemeChoice } from '../theme.js';
import { SettingsIcon } from './icons.js';
import { LaunchersImportDialog } from './LaunchersImportDialog.js';
import { Popover } from './Popover.js';
import { SoundsDialog } from './SoundsDialog.js';

/** Theme, effects and sound, the same choices as before, behind one button in the header; also the launchers to and from a file. */
export function SettingsMenu({ onRecentErrors }: { onRecentErrors: () => void }): React.JSX.Element {
  const { effects, sound, themeChoice, barLimits, pasteWarning } = useStore();
  // Outside the panel, so that the dialog stays open when the panel closes.
  const [sounds, setSounds] = useState(false);
  const [importing, setImporting] = useState<{ fileName: string; doc: unknown } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const exportLaunchers = (): void => {
    api
      .exportLaunchers()
      .then((doc) => downloadJson(doc, launchersFileName()))
      .catch((e: unknown) => window.alert((e as Error).message));
  };

  const pickedFile = (file: File | undefined): void => {
    if (!file) return;
    file
      .text()
      .then((text) => {
        let doc: unknown = null;
        try {
          doc = JSON.parse(text);
        } catch {
          // Not JSON: the dialog says it is not a launchers file.
        }
        setImporting({ fileName: file.name, doc });
      })
      .catch((e: unknown) => window.alert((e as Error).message));
  };

  return (
    <>
      <Popover label="Theme, effects and sound" button={<SettingsIcon size={20} />}>
        {(close) => (
          <div className="settings-panel">
            <label>
              <span>Theme</span>
              <select value={themeChoice} onChange={(e) => setTheme(e.target.value as ThemeChoice)}>
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
                <option value="talentia">Talentia</option>
              </select>
            </label>
            <label>
              <span>Effects</span>
              <select value={effects} onChange={(e) => setEffects(e.target.value as EffectsLevel)}>
                <option value="full">Full</option>
                <option value="reduced">Reduced</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label title="The plan limits shown in the top bar: Claude Code's current session (the 5-hour window), its current week, or both">
              <span>Top bar limits</span>
              <select value={barLimits} onChange={(e) => setBarLimits(e.target.value as BarLimits)}>
                <option value="both">Session and week</option>
                <option value="session">Current session</option>
                <option value="week">Current week</option>
              </select>
            </label>
            <label className="check" title="A soft chime when a session starts waiting for you">
              <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} />
              <span>Sound</span>
            </label>
            <label className="check" title="A right-click pastes on Windows: in a shell that would run each line of the text as a command (cmd, PowerShell), ask first when it has several lines">
              <input type="checkbox" checked={pasteWarning} onChange={(e) => setPasteWarning(e.target.checked)} />
              <span>Ask before a right-click pastes several lines</span>
            </label>
            <button
              type="button"
              onClick={() => {
                close();
                setSounds(true);
              }}
            >
              Sounds…
            </button>
            <button
              type="button"
              onClick={() => {
                close();
                onRecentErrors();
              }}
            >
              Recent errors…
            </button>
            <button
              type="button"
              title="Save your launchers, with their background images, to a file to import on another computer. Environment variables are left out; commands, arguments and folders are saved as written, so keep keys and tokens out of the arguments."
              onClick={() => {
                close();
                exportLaunchers();
              }}
            >
              Export launchers…
            </button>
            <button
              type="button"
              title="Add launchers from a file exported by ShellYard"
              onClick={() => {
                close();
                fileInput.current?.click();
              }}
            >
              Import launchers…
            </button>
          </div>
        )}
      </Popover>
      {/* Outside the panel too: the panel is gone by the time a file is chosen. */}
      <input
        ref={fileInput}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(e) => {
          pickedFile(e.target.files?.[0]);
          // Cleared, so that choosing the same file again is a change too.
          e.target.value = '';
        }}
      />
      {sounds && <SoundsDialog onClose={() => setSounds(false)} />}
      {importing && <LaunchersImportDialog fileName={importing.fileName} doc={importing.doc} onClose={() => setImporting(null)} />}
    </>
  );
}
