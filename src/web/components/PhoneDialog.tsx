import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LanDevice, LanInfo, LanPairing } from '../../shared/types.js';
import { api } from '../api.js';
import { useEscape } from '../escape.js';
import { expiryText, firewallCommand, lastSeenText, qrPath, stopReasonText, timeLeft } from '../phone.js';
import { useStore } from '../store.js';

/** Margin around the QR code, in modules: readers need a quiet zone of four. */
const QUIET = 4;

function QrCode({ text, label }: { text: string; label: string }): React.JSX.Element {
  const qr = useMemo(() => qrPath(text), [text]);
  const side = qr.size + 2 * QUIET;
  return (
    <div className="phone-qr">
      <svg viewBox={`${-QUIET} ${-QUIET} ${side} ${side}`} shapeRendering="crispEdges" role="img" aria-label={label}>
        <rect x={-QUIET} y={-QUIET} width={side} height={side} fill="#fff" />
        <path d={qr.d} fill="#000" />
      </svg>
    </div>
  );
}

/** What the panel asks of the computer; each answers with phone access as it now is. */
export interface PhoneActions {
  setEnabled(enabled: boolean, address?: string): void;
  startPairing(name: string): void;
  cancelPairing(): void;
  setFullControl(id: string, fullControl: boolean): void;
  disconnect(id: string): void;
  remove(id: string): void;
  removeAll(): void;
}

/** Phone access: switch it on for one trusted network, add devices one at a time, see and cut them. */
export function PhoneDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { lan } = useStore();
  const [info, setInfo] = useState<LanInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEscape(onClose);

  // Read again whenever the status says something changed: on, off, a device, the pairing.
  const changeKey = lan ? `${lan.enabled}|${lan.revision}|${lan.clients}|${lan.disabledByPolicy}|${lan.addresses.map((a) => a.ip).join(',')}` : '';
  useEffect(() => {
    let live = true;
    api.lan().then(
      (i) => live && setInfo(i),
      (e: unknown) => live && setError((e as Error).message),
    );
    return () => {
      live = false;
    };
  }, [changeKey]);

  // The pairing's countdown.
  const pairing = info?.pairing ?? null;
  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pairing?.deviceId]);

  const run = (change: () => Promise<LanInfo>): void => {
    setBusy(true);
    setError(null);
    change().then(
      (next) => {
        setInfo(next);
        setNow(Date.now());
        setBusy(false);
      },
      (e: unknown) => {
        setError((e as Error).message);
        setBusy(false);
      },
    );
  };
  const actions: PhoneActions = {
    setEnabled: (enabled, address) => run(() => api.setLan(enabled, address)),
    startPairing: (name) => run(() => api.startPairing(name)),
    cancelPairing: () => run(() => api.cancelPairing()),
    setFullControl: (id, v) => run(() => api.setFullControl(id, v)),
    disconnect: (id) => run(() => api.disconnectDevice(id)),
    remove: (id) => run(() => api.removeDevice(id)),
    removeAll: () => run(() => api.removeAllDevices()),
  };

  return createPortal(
    <div
      className="overlay"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog phone-dialog" role="dialog" aria-label="Phone access">
        <PhoneAccessPanel info={info} busy={busy} error={error} now={now} actions={actions} />
        <div className="dialog-buttons">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The dialog's content, from phone access as the computer has it. */
export function PhoneAccessPanel({ info, busy, error, now, actions }: { info: LanInfo | null; busy: boolean; error: string | null; now: number; actions: PhoneActions }): React.JSX.Element {
  const [picked, setPicked] = useState<string | null>(null);
  const [trusted, setTrusted] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);

  if (info?.disabledByPolicy) {
    return (
      <>
        <h2>Phone access</h2>
        <p className="notice" role="status">
          Phone access is disabled by your organization.
        </p>
        <p className="hint">An administrator turned it off on this computer. ShellYard itself works as before, on this computer only.</p>
      </>
    );
  }

  const address = info?.addresses.find((a) => a.ip === picked) ?? info?.addresses[0] ?? null;
  const stopped = info && !info.enabled ? stopReasonText(info.stoppedBecause, info.idleMinutes) : null;
  return (
    <>
      <h2>Phone access</h2>
      <p className="hint">
        See your sessions on your own phone or tablet, on the same network as this computer, and answer them. Use it only on a network you trust, such as your home Wi-Fi: not
        on public, hotel or guest networks.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {info === null && <p className="hint">Loading…</p>}
      {info && !info.enabled && (
        <section className="phone-section" aria-label="Switch on">
          {stopped && (
            <p className="notice" role="status">
              {stopped}
            </p>
          )}
          {info.addresses.length === 0 ? (
            <p className="hint">This computer has no address on a private network right now. Connect it to your Wi-Fi and it shows up here.</p>
          ) : (
            <>
              <label>
                <span>Network</span>
                <select value={address?.ip ?? ''} onChange={(e) => setPicked(e.target.value)}>
                  {info.addresses.map((a) => (
                    <option key={a.ip} value={a.ip}>
                      {a.name} · {a.ip} ({a.subnet})
                    </option>
                  ))}
                </select>
              </label>
              <label className="check">
                <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />
                <span>I trust this network: it is my home network, or one only I and people I trust use</span>
              </label>
              <button type="button" className="primary" disabled={busy || !trusted || !address} onClick={() => address && actions.setEnabled(true, address.ip)}>
                Switch on
              </button>
              <p className="hint">
                It switches itself off after {info.idleMinutes} minutes without use, when this computer is locked or changes networks, and when ShellYard restarts.
              </p>
            </>
          )}
        </section>
      )}
      {info?.enabled && info.address && (
        <section className="phone-section" aria-label="On">
          <p className="phone-on">
            <b>On</b> at <code>https://{info.address.ip}:{info.port}</code>, for the devices allowed in below, on {info.address.name} ({info.address.subnet}).{' '}
            {info.clients > 0 ? `${info.clients} connected now.` : 'Nobody connected.'}
          </p>
          <button type="button" disabled={busy} onClick={() => actions.setEnabled(false)}>
            Switch off
          </button>
        </section>
      )}

      {info?.enabled && (
        <section className="phone-section" aria-label="Add a device">
          <h3>Add a device</h3>
          {info.pairing ? <Pairing pairing={info.pairing} info={info} busy={busy} now={now} onCancel={actions.cancelPairing} /> : <AddDevice busy={busy} onStart={actions.startPairing} />}
        </section>
      )}

      {info && info.devices.length > 0 && (
        <section className="phone-section" aria-label="Devices">
          <h3>Devices</h3>
          <ul className="phone-devices">
            {info.devices.map((d) => (
              <DeviceRow key={d.id} device={d} busy={busy} now={now} actions={actions} />
            ))}
          </ul>
          {confirmAll ? (
            <div className="phone-actions">
              <span>Remove every device? Each would have to be paired again.</span>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => {
                  setConfirmAll(false);
                  actions.removeAll();
                }}
              >
                Remove all
              </button>
              <button type="button" onClick={() => setConfirmAll(false)}>
                Keep them
              </button>
            </div>
          ) : (
            <button type="button" disabled={busy} onClick={() => setConfirmAll(true)}>
              Remove all devices…
            </button>
          )}
        </section>
      )}

      {info && info.log.length > 0 && (
        <details className="phone-section phone-log">
          <summary>Activity</summary>
          <ol>
            {info.log.slice(0, 30).map((e, i) => (
              <li key={`${e.at}-${i}`}>
                <time dateTime={new Date(e.at).toISOString()}>{new Date(e.at).toLocaleString()}</time> <b>{e.device ?? 'This computer'}</b>
                {e.ip ? ` (${e.ip})` : ''}: {e.action}
              </li>
            ))}
          </ol>
        </details>
      )}

      <ul className="hint phone-notes">
        <li>
          A device may watch your sessions, answer a permission request once (allow or deny) and send a prompt. Typing in terminals, starting or changing sessions and the rest
          need <b>Full control</b>, which you switch on per device. Rules, settings and phone access itself stay on this computer.
        </li>
        <li>
          If the phone cannot connect, this computer's firewall is blocking it. On Windows, allow these ports on private networks only (PowerShell as administrator):{' '}
          <code className="phone-command">{firewallCommand(info?.port ?? 7718)}</code>
        </li>
        <li>Notifications are not shown on the phone: phone browsers keep them for installed apps.</li>
      </ul>
    </>
  );
}

function AddDevice({ busy, onStart }: { busy: boolean; onStart: (name: string) => void }): React.JSX.Element {
  const [name, setName] = useState('');
  return (
    <form
      className="phone-add"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onStart(name.trim());
      }}
    >
      <label>
        <span>Its name</span>
        <input type="text" value={name} maxLength={40} placeholder="My phone" onChange={(e) => setName(e.target.value)} />
      </label>
      <button type="submit" className="primary" disabled={busy || !name.trim()}>
        Add device
      </button>
      <p className="hint">One device at a time, set up within a few minutes. You allow it in on this computer at the end.</p>
    </form>
  );
}

/** A pairing under way: the QR code, the root's fingerprint to compare, then the password. */
function Pairing({ pairing, info, busy, now, onCancel }: { pairing: LanPairing; info: LanInfo; busy: boolean; now: number; onCancel: () => void }): React.JSX.Element {
  const [matches, setMatches] = useState(false);
  return (
    <div className="phone-pairing">
      <ol className="phone-steps-list">
        <li>
          <p>
            Scan this with <b>{pairing.name}</b>'s camera. Its browser warns once that the connection is not private, as it does not know ShellYard's certificate yet: go on
            this once (Android: <b>Advanced › Proceed</b>; iPhone: <b>Show Details › visit this website</b>).
          </p>
          {pairing.downloaded ? <p className="hint">The page was opened and the device took its certificate.</p> : <QrCode text={pairing.url} label={`QR code of the pairing page for ${pairing.name}`} />}
        </li>
        <li>
          <p>The page on the device shows the fingerprint of the certificate it was given. Before going on, check that it starts with:</p>
          <p className="phone-code" aria-label="Fingerprint start">
            {info.root?.fingerprintStart ?? '—'}
          </p>
          <label className="check">
            <input type="checkbox" checked={matches} onChange={(e) => setMatches(e.target.checked)} />
            <span>The device shows the same</span>
          </label>
        </li>
        <li>
          {matches ? (
            <>
              <p>When the device installs its certificate, it asks for this password. It is shown here only:</p>
              <p className="phone-code" aria-label="Password">
                {pairing.password}
              </p>
            </>
          ) : (
            <p className="hint">The certificate's password shows here once the fingerprints match. If they do not, cancel: something else answered the device.</p>
          )}
        </li>
        <li>
          <p>Then open ShellYard from the device's page. This computer asks you to allow it in, with a code to compare.</p>
        </li>
      </ol>
      <div className="phone-actions">
        <span className="hint" aria-live="polite">
          Ends in {timeLeft(pairing.expiresAt, now)}
        </span>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function DeviceRow({ device: d, busy, now, actions }: { device: LanDevice; busy: boolean; now: number; actions: PhoneActions }): React.JSX.Element {
  return (
    <li className="phone-device">
      <div>
        <b>{d.name}</b>
        {d.connections > 0 && <span className="phone-live"> · connected</span>}
        <div className="hint">
          {d.network} · {lastSeenText(d.lastSeenAt, now)}
          {d.lastIp ? ` from ${d.lastIp}` : ''} · {expiryText(d.expiresAt, now)}
        </div>
      </div>
      <label className="check" title="Type in terminals, start and change sessions: as on this computer, phone access and rules aside">
        <input type="checkbox" checked={d.fullControl} disabled={busy} onChange={(e) => actions.setFullControl(d.id, e.target.checked)} />
        <span>Full control</span>
      </label>
      {d.connections > 0 && (
        <button type="button" disabled={busy} onClick={() => actions.disconnect(d.id)}>
          Disconnect
        </button>
      )}
      <button type="button" disabled={busy} onClick={() => actions.remove(d.id)} title="It can no longer connect; to use it again, add it again">
        Remove
      </button>
    </li>
  );
}
