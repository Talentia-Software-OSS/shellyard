import qrcode from 'qrcode-generator';
import type { LanStopReason } from '../shared/types.js';

// Phone access, as the page sees it: the QR code of the link, and whether this page itself was
// opened through it (from a phone, the address is the computer's IP, not a name of its own).

/** True when the page was opened by an IPv4 address: through phone access, not on this computer. */
export function onPhoneLink(hostname: string = location.hostname): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) && !hostname.startsWith('127.');
}

/**
 * The QR code of a text as one SVG path, one unit per module, and the number of modules on a
 * side. Drawn by the page itself (no markup from the library), dark on white so phones read it
 * in every theme.
 */
export function qrPath(text: string): { size: number; d: string } {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let d = '';
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) d += `M${col} ${row}h1v1h-1z`;
    }
  }
  return { size, d };
}

/** Why phone access switched itself off, as the dialog says it. */
export function stopReasonText(reason: LanStopReason | null, idleMinutes: number): string | null {
  switch (reason) {
    case 'idle':
      return `It switched itself off after ${idleMinutes} minutes without use.`;
    case 'locked':
      return 'It switched itself off when this computer was locked.';
    case 'network':
      return 'It switched itself off when this computer changed networks.';
    case 'policy':
      return "It was switched off by your organization's policy.";
    default:
      return null;
  }
}

/**
 * A Windows firewall rule that lets devices reach phone access on private networks only: the
 * port of ShellYard and the next one (the pairing page), nothing else of Node.js.
 */
export function firewallCommand(port: number): string {
  return `New-NetFirewallRule -DisplayName "ShellYard phone access" -Direction Inbound -Protocol TCP -LocalPort ${port}-${port + 1} -Profile Private -Action Allow`;
}

/** Minutes and seconds left, as "4:05"; "0:00" once over. */
export function timeLeft(until: number, now: number): string {
  const s = Math.max(0, Math.ceil((until - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** When a device was last seen, in words. */
export function lastSeenText(at: number | null, now: number): string {
  if (at === null) return 'never connected';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'seen just now';
  if (minutes < 60) return `seen ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `seen ${hours} h ago`;
  return `seen ${Math.floor(hours / 24)} d ago`;
}

/** How long a device's certificate has left, in words. */
export function expiryText(expiresAt: number, now: number): string {
  const days = Math.ceil((expiresAt - now) / 86_400_000);
  if (days <= 0) return 'expired: pair it again';
  return days === 1 ? 'expires tomorrow' : `expires in ${days} days`;
}
