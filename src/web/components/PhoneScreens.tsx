import { useState } from 'react';
import type { LanEvent, LanPendingDevice } from '../../shared/types.js';
import type { PhoneStage } from '../device.js';

/** What a phone shows until it is in: connecting, waiting for the computer, or why not. */
export function PhoneScreen({ phone }: { phone: Exclude<PhoneStage, { stage: 'in' }> }): React.JSX.Element {
  switch (phone.stage) {
    case 'starting':
      return (
        <main className="down">
          <h1>Connecting to the computer…</h1>
        </main>
      );
    case 'waiting':
      return (
        <main className="down phone-wait">
          <h1>Allow this device on the computer</h1>
          <p>The computer asks whether to let this device in, with a code. Allow it only if the code there is this one:</p>
          <p className="phone-code" aria-label="This device's code">
            {phone.code}
          </p>
          <p className="hint">This page goes on by itself once you have allowed it.</p>
        </main>
      );
    case 'unreachable':
      return (
        <main className="down">
          <h1>The computer does not answer</h1>
          <p>Phone access may be off, the computer asleep or on another network, or this device was refused or removed there. This page tries again by itself.</p>
        </main>
      );
    case 'refused':
      return phone.why === 'pairing-over' ? (
        <main className="down">
          <h1>This pairing no longer works</h1>
          <p>It was used already, or its few minutes ran out. On the computer, open Phone access and add the device again.</p>
        </main>
      ) : (
        <main className="down">
          <h1>This device is not allowed in</h1>
          <p>
            On the computer, open Phone access and add it: a device is set up from there, with a QR code. If it was set up before, it was removed, or its 30 days ran out, or the
            computer is on another network now.
          </p>
        </main>
      );
  }
}

/** On the computer: a device that paired asks to be let in. One at a time, on top of everything. */
export function ApprovalPrompt({ device, busy, onAnswer }: { device: LanPendingDevice; busy: boolean; onAnswer: (allow: boolean, fullControl: boolean) => void }): React.JSX.Element {
  const [full, setFull] = useState(false);
  return (
    <div className="overlay approval-overlay">
      <div className="dialog approval-prompt" role="alertdialog" aria-modal="true" aria-labelledby="approval-title" aria-describedby="approval-text">
        <h2 id="approval-title">
          {device.name} wants to connect{device.ip ? ` (${device.ip})` : ''}
        </h2>
        <p id="approval-text">Allow it only if you are setting it up now, and it shows this same code:</p>
        <p className="phone-code" aria-label="Its code">
          {device.code}
        </p>
        <label className="check">
          <input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} />
          <span>Full control: type in terminals, start and change sessions. Without it, it may watch, answer once and send prompts.</span>
        </label>
        <div className="dialog-buttons">
          <button type="button" disabled={busy} onClick={() => onAnswer(false, false)}>
            Deny
          </button>
          <button type="button" className="primary" disabled={busy} onClick={() => onAnswer(true, full)}>
            Allow
          </button>
        </div>
      </div>
    </div>
  );
}

/** On the computer: a notice for each device that connects, with a way to cut it at once. */
export function LanNotices({ events, onDisconnect, onDismiss }: { events: LanEvent[]; onDisconnect: (e: LanEvent) => void; onDismiss: (e: LanEvent) => void }): React.JSX.Element | null {
  if (events.length === 0) return null;
  return (
    <div className="lan-notices" role="status" aria-live="polite">
      {events.map((e) => (
        <div key={`${e.deviceId}-${e.at}`} className="lan-notice">
          <span>
            <b>{e.name}</b> connected through phone access{e.ip ? ` from ${e.ip}` : ''}.
          </span>
          <button type="button" onClick={() => onDisconnect(e)}>
            Disconnect
          </button>
          <button type="button" className="icon" aria-label="Dismiss" onClick={() => onDismiss(e)}>
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
