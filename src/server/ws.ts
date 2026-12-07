import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ClientMessage, LanEvent, LanStatus, ServerMessage } from '../shared/types.js';
import { localGate, tokenFromProtocols, WS_PROTOCOL, type Access, type Gate } from './auth.js';
import type { SessionManager } from './session-manager.js';
import type { ActivityMeter } from './activity.js';
import type { RuleStore } from './area-rules.js';
import type { ClosedStore } from './closed.js';
import type { ScheduleStore } from './schedules.js';
import type { StoryStore } from './stories.js';
import type { UsageStore } from './usage.js';
import type { ErrorReporter } from './errors.js';
import type { ChangeTracker } from './changes.js';

interface Subscription {
  /** False while the snapshot is being taken; what happens meanwhile is held back until it is sent. */
  ready: boolean;
  buffer: ServerMessage[];
}

export interface Client {
  ws: WebSocket;
  subs: Map<string, Subscription>;
  access: Access;
  /** The handshake, kept to check the device's proof against its connection. */
  req: IncomingMessage;
  /** The session token it connected with, checked again while it stays open. */
  token: string | null;
  /** False for a paired device until it has signed its challenge: it is sent nothing else. */
  ready: boolean;
  nonce: string | null;
  /** When a device's typing into each session was last written to the phone access log. */
  typedAt: Map<string, number>;
}

/** How long a paired device has to sign the challenge of its connection. */
const PROOF_MS = 10_000;
/** Typing from a device is written to the log once a minute per session at most. */
const TYPED_LOG_MS = 60_000;

function refuse(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function parseMessage(raw: string): ClientMessage | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.t === 'proof') return typeof o.signature === 'string' ? { t: 'proof', signature: o.signature } : null;
  if (o.t === 'seen') return { t: 'seen' };
  if (typeof o.id !== 'string') return null;
  switch (o.t) {
    case 'attach':
    case 'resize':
      if (typeof o.cols !== 'number' || typeof o.rows !== 'number') return null;
      return { t: o.t, id: o.id, cols: o.cols, rows: o.rows };
    case 'detach':
      return { t: 'detach', id: o.id };
    case 'input':
      if (typeof o.data !== 'string') return null;
      return { t: 'input', id: o.id, data: o.data };
    default:
      return null;
  }
}

/** What the WebSocket needs of phone access. */
export interface WebSocketLan {
  status(): LanStatus;
  onChange(cb: (s: LanStatus) => void): void;
  onEvent?(cb: (e: LanEvent) => void): void;
  /** A device did something (it is not idle). */
  noteActivity?(deviceId: string, ip: string | null): void;
  /** A device's page connected and proved its key. */
  connected?(access: Access): void;
  record?(device: string | null, ip: string | null, action: string): void;
}

export interface WebSocketDeps {
  manager: SessionManager;
  stories?: StoryStore;
  rules?: RuleStore;
  closed?: ClosedStore;
  schedules?: ScheduleStore;
  usage?: UsageStore;
  activity?: ActivityMeter;
  errors?: ErrorReporter;
  changes?: ChangeTracker;
  /** The status of phone access, sent to every page so the header can say it is on. */
  lan?: WebSocketLan;
  port: number;
  pageHost: string;
  token: string;
  /** What this listener lets in; absent, the loopback listener's own (see http.ts). */
  gate?: Gate;
  /** A page connected or left. */
  onClients?: () => void;
  /** Shared with the other listeners' WebSocket handles; absent, this handle's pages only. */
  pages?: Pages;
}

export interface WebSocketHandle {
  close(): void;
  /** Pages connected (for a device: that have proved its key). */
  clientCount(): number;
  clientsOf(deviceId: string): number;
  /** Closes every connected page, keeping the WebSocket server ready for new ones. */
  disconnectAll(): void;
  disconnectDevice(deviceId: string): void;
  /**
   * Closes each device's page that would no longer be let in: its session ran out, or the
   * device was removed, its certificate expired, or its level changed. Run every few seconds.
   */
  recheck(): void;
}

/**
 * The pages of every listener of one server (this computer's, and phone access's): each has a
 * WebSocket handle of its own, but a terminal has one size. A page on this computer decides it,
 * and every page showing the terminal hears of a change, whichever listener it came through.
 */
export class Pages {
  private readonly groups = new Set<ReadonlySet<Client>>();

  join(group: ReadonlySet<Client>): void {
    this.groups.add(group);
  }

  leave(group: ReadonlySet<Client>): void {
    this.groups.delete(group);
  }

  *all(): Iterable<Client> {
    for (const g of this.groups) yield* g;
  }
}

const deviceOf = (c: Client): string | null => (c.access.level === 'local' ? null : c.access.deviceId);

/** What a device is told of phone access: whether it is on, not who else is pairing or where. */
function forDevice(s: LanStatus): LanStatus {
  return { ...s, addresses: [], pending: [] };
}

export function attachWebSocket(server: Server, deps: WebSocketDeps): WebSocketHandle {
  const { manager } = deps;
  const gate = deps.gate ?? localGate(deps.port, deps.pageHost, deps.token);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    // Answer with the protocol name only; the token entry is never echoed back.
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  const clients = new Set<Client>();
  const pages = deps.pages ?? new Pages();
  pages.join(clients);

  const send = (c: Client, m: ServerMessage): void => {
    if (c.ready && c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(m));
  };
  const each = (fn: (c: Client) => void): void => {
    for (const c of clients) if (c.ready) fn(c);
  };

  manager.onChange((sessions) => each((c) => send(c, { t: 'sessions', sessions })));
  deps.stories?.onChange((stories) => each((c) => send(c, { t: 'stories', stories })));
  deps.rules?.onChange((rules) => each((c) => send(c, { t: 'rules', rules })));
  deps.closed?.onChange((closed) => each((c) => send(c, { t: 'closed', closed })));
  deps.schedules?.onChange((schedules) => each((c) => send(c, { t: 'schedules', schedules })));
  deps.errors?.onChange((errors) => each((c) => send(c, { t: 'errors', errors })));
  deps.changes?.onChange((changes) => each((c) => send(c, { t: 'changes', changes })));
  deps.lan?.onChange((lan) => each((c) => send(c, { t: 'lan', lan: c.access.level === 'local' ? lan : forDevice(lan) })));
  // A device connecting is news for the pages on this computer only.
  deps.lan?.onEvent?.((event) => each((c) => c.access.level === 'local' && send(c, { t: 'lanEvent', event })));

  // Usage changes with every status report; clients get at most one update per pulse.
  let usageDirty = false;
  deps.usage?.onChange(() => (usageDirty = true));
  let usageDay = deps.usage?.today();
  // Activity is sent on each pulse while anything is printing, then once more, empty, so
  // that the rev counters fall back to rest.
  let wasActive = false;
  const pulse = setInterval(() => {
    // Read even with nobody connected: reading is what clears sessions that went quiet.
    const rates = deps.activity?.rates();
    if (clients.size === 0) {
      wasActive = false;
      return;
    }
    if (deps.usage) {
      // "Today" changes at midnight even if no session reports anything.
      const day = deps.usage.today();
      if (day !== usageDay) {
        usageDay = day;
        usageDirty = true;
      }
      if (usageDirty) {
        usageDirty = false;
        const usage = deps.usage.summary();
        each((c) => send(c, { t: 'usage', usage }));
      }
    }
    if (rates) {
      const active = Object.keys(rates).length > 0;
      if (active || wasActive) each((c) => send(c, { t: 'activity', rates }));
      wasActive = active;
    }
    // Twice per measuring window (activity counts the last second), so that a burst landing
    // just after one tick is still inside the window at the next.
  }, 500);
  pulse.unref?.();

  manager.onOutput((id, data) => {
    for (const c of clients) {
      const sub = c.subs.get(id);
      if (!sub) continue;
      const m: ServerMessage = { t: 'output', id, data };
      if (sub.ready) send(c, m);
      else sub.buffer.push(m);
    }
  });

  /**
   * Resizes a session and tells the pages showing it, in the stream of its output: what the
   * program prints from here on is drawn for the new size, so a terminal has to take the size
   * at this very point. Taking it later (from the session list) leaves its screen out of place.
   */
  function resize(id: string, cols: number, rows: number): void {
    const before = manager.get(id);
    if (!before) return;
    manager.resize(id, cols, rows);
    const after = manager.get(id);
    if (!after || (after.cols === before.cols && after.rows === before.rows)) return;
    const m: ServerMessage = { t: 'size', id, cols: after.cols, rows: after.rows };
    for (const c of pages.all()) {
      const sub = c.subs.get(id);
      if (!sub) continue;
      if (sub.ready) send(c, m);
      else sub.buffer.push(m);
    }
  }

  /**
   * A page on this computer decides the size of the terminals it shows: a phone looking at the
   * same session must not reflow the desktop to its width. A phone decides only while no page on
   * this computer shows the session.
   */
  const shownHere = (id: string): boolean => [...pages.all()].some((x) => x.access.level === 'local' && x.subs.has(id));
  function sizeFrom(c: Client, id: string, cols: number, rows: number): void {
    if (c.access.level !== 'local' && shownHere(id)) {
      const s = manager.get(id);
      // Told, so that it takes this size rather than wait for one that is not coming.
      if (s && c.subs.get(id)?.ready) send(c, { t: 'size', id, cols: s.cols, rows: s.rows, kept: true });
      return;
    }
    resize(id, cols, rows);
  }

  function attach(c: Client, id: string, cols: number, rows: number): void {
    if (!manager.get(id)) return;
    if (c.access.level === 'local' || !shownHere(id)) resize(id, cols, rows);
    // Buffering starts in the same tick as the snapshot request, so the two meet exactly:
    // the snapshot holds everything before this point, the buffer everything after.
    const sub: Subscription = { ready: false, buffer: [] };
    c.subs.set(id, sub);
    void manager.snapshot(id).then((snapshot) => {
      // A newer attach or a detach has replaced this subscription: drop the stale answer.
      if (c.subs.get(id) !== sub || snapshot === null) return;
      // With the size the screen had as it was serialized, which the terminal has to have to
      // draw it; a resize since then is in the buffer, after it.
      send(c, { t: 'snapshot', id, ...snapshot });
      for (const m of sub.buffer) send(c, m);
      sub.buffer = [];
      sub.ready = true;
    });
  }

  function typed(c: Client, id: string): void {
    if (c.access.level === 'local') return;
    const now = Date.now();
    if (now - (c.typedAt.get(id) ?? 0) < TYPED_LOG_MS) return;
    c.typedAt.set(id, now);
    deps.lan?.record?.(c.access.device, c.access.ip, `Typed in "${manager.get(id)?.name ?? id}"`);
  }

  function welcome(c: Client): void {
    c.ready = true;
    deps.onClients?.();
    send(c, { t: 'sessions', sessions: manager.list() });
    if (deps.stories) send(c, { t: 'stories', stories: deps.stories.list() });
    if (deps.rules) send(c, { t: 'rules', rules: deps.rules.list() });
    if (deps.closed) send(c, { t: 'closed', closed: deps.closed.list() });
    if (deps.schedules) send(c, { t: 'schedules', schedules: deps.schedules.list() });
    if (deps.usage) send(c, { t: 'usage', usage: deps.usage.summary() });
    if (deps.errors) send(c, { t: 'errors', errors: deps.errors.list() });
    if (deps.changes) send(c, { t: 'changes', changes: deps.changes.list() });
    if (deps.lan) send(c, { t: 'lan', lan: c.access.level === 'local' ? deps.lan.status() : forDevice(deps.lan.status()) });
  }

  function onMessage(c: Client, raw: string): void {
    const m = parseMessage(raw);
    if (!c.ready) {
      // A device's first word must be the signature of its challenge, by its own key.
      const nonce = c.nonce;
      c.nonce = null;
      if (m?.t !== 'proof' || nonce === null || !gate.verifyProof?.(c.req, nonce, m.signature)) {
        c.ws.terminate();
        return;
      }
      welcome(c);
      deps.lan?.connected?.(c.access);
      return;
    }
    if (!m || m.t === 'proof') return;
    if (c.access.level !== 'local') deps.lan?.noteActivity?.(c.access.deviceId, c.access.ip);
    switch (m.t) {
      case 'attach':
        attach(c, m.id, m.cols, m.rows);
        break;
      case 'detach':
        c.subs.delete(m.id);
        break;
      case 'input':
        // Typing into a terminal is full control: a device that may only watch and answer
        // answers through the API, which never makes a rule nor runs a command.
        if (c.access.level === 'answer') break;
        typed(c, m.id);
        manager.input(m.id, m.data);
        break;
      case 'resize':
        sizeFrom(c, m.id, m.cols, m.rows);
        break;
    }
  }

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/ws') return refuse(socket, 404, 'Not Found');
    // Only the page of this start connects; a tab from an earlier start is refused as unauthorized.
    const hostKind = gate.classify(req);
    if (hostKind === 'stale-page') return refuse(socket, 401, 'Unauthorized');
    if (hostKind !== 'page') return refuse(socket, 403, 'Forbidden');
    // A page on any site can open a WebSocket to localhost; the Origin check is what stops it.
    if (!gate.originAllowed(req.headers.origin, req)) return refuse(socket, 403, 'Forbidden');
    // A browser cannot add headers to a WebSocket handshake, so the page offers the token as
    // a subprotocol. Unlike a cookie, it is sent only because the page chose to send it.
    // Checked at each handshake: once a device is removed, its session opens nothing.
    const token = tokenFromProtocols(req.headers['sec-websocket-protocol']);
    const access = gate.authorize(req, token);
    if (!access) return refuse(socket, 401, 'Unauthorized');
    const nonce = access.level === 'local' ? null : (gate.challenge?.(req) ?? null);
    if (access.level !== 'local' && nonce === null) return refuse(socket, 401, 'Unauthorized');

    wss.handleUpgrade(req, socket, head, (ws) => {
      const client: Client = { ws, subs: new Map(), access, req, token, ready: false, nonce, typedAt: new Map() };
      let proofTimer: ReturnType<typeof setTimeout> | undefined;
      clients.add(client);
      ws.on('message', (data, isBinary) => {
        if (!isBinary) onMessage(client, String(data));
      });
      const leave = (): void => {
        clearTimeout(proofTimer);
        if (clients.delete(client) && client.ready) deps.onClients?.();
      };
      ws.on('close', leave);
      ws.on('error', leave);
      if (access.level === 'local') welcome(client);
      else {
        // Sent directly: until the proof, `send` sends this client nothing.
        ws.send(JSON.stringify({ t: 'challenge', nonce: nonce ?? '' } satisfies ServerMessage));
        proofTimer = setTimeout(() => {
          if (!client.ready) ws.terminate();
        }, PROOF_MS);
        proofTimer.unref?.();
      }
    });
  };

  server.on('upgrade', onUpgrade);

  const drop = (pick: (c: Client) => boolean): void => {
    let had = false;
    for (const c of [...clients]) {
      if (!pick(c)) continue;
      had ||= c.ready;
      c.ws.terminate();
      clients.delete(c);
    }
    if (had) deps.onClients?.();
  };

  return {
    close(): void {
      server.off('upgrade', onUpgrade);
      pages.leave(clients);
      clearInterval(pulse);
      for (const c of clients) c.ws.terminate();
      clients.clear();
      wss.close();
    },
    clientCount: () => [...clients].filter((c) => c.ready).length,
    clientsOf: (deviceId) => [...clients].filter((c) => c.ready && deviceOf(c) === deviceId).length,
    disconnectAll: () => drop(() => true),
    disconnectDevice: (deviceId) => drop((c) => deviceOf(c) === deviceId),
    recheck: () =>
      drop((c) => {
        if (c.access.level === 'local') return false;
        const now = gate.authorize(c.req, c.token);
        return now === null || now.level !== c.access.level;
      }),
  };
}
