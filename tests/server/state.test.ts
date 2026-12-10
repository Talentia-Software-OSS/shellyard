import { describe, expect, it } from 'vitest';
import { initialState, reduce, type StatusEvent, type StatusState } from '../../src/server/state.js';

const idle: StatusState = { status: 'idle', reason: null };
const working: StatusState = { status: 'working', reason: null };
const blocked: StatusState = { status: 'attention', reason: 'blocked' };
const finished: StatusState = { status: 'attention', reason: 'finished' };
const maybe: StatusState = { status: 'attention', reason: 'maybe-waiting' };
const exited: StatusState = { status: 'exited', reason: null };
const live = [idle, working, blocked, finished, maybe];

describe('initialState', () => {
  it('starts a claude session idle', () => expect(initialState('claude')).toEqual(idle));
  it('starts a shell session running', () =>
    expect(initialState('shell')).toEqual({ status: 'running', reason: null }));
});

describe('reduce (claude)', () => {
  const table: Array<[string, StatusEvent, StatusState[], StatusState]> = [
    ['UserPromptSubmit', { type: 'hook', name: 'UserPromptSubmit' }, live, working],
    ['PreToolUse', { type: 'hook', name: 'PreToolUse' }, [idle, working, finished, maybe], working],
    ['PostToolUse', { type: 'hook', name: 'PostToolUse' }, [idle, working, finished, maybe], working],
    ['Notification', { type: 'hook', name: 'Notification', idleReminder: false }, live, blocked],
    ['idle reminder while working', { type: 'hook', name: 'Notification', idleReminder: true }, [working], blocked],
    ['Stop', { type: 'hook', name: 'Stop' }, live, finished],
    ['input on blocked', { type: 'input' }, [blocked], working],
    ['output on maybe-waiting', { type: 'output' }, [maybe], working],
    ['silence on working', { type: 'silence' }, [working], maybe],
    ['ack on finished', { type: 'ack' }, [finished], idle],
    ['exit', { type: 'exit' }, live, exited],
  ];
  for (const [label, event, froms, to] of table) {
    for (const from of froms) {
      it(`${label}: ${from.status}/${from.reason} -> ${to.status}/${to.reason}`, () => {
        expect(reduce('claude', from, event)).toEqual(to);
      });
    }
  }

  const unchanged: Array<[string, StatusEvent, StatusState[]]> = [
    ['input', { type: 'input' }, [idle, working, finished, maybe]],
    ['output', { type: 'output' }, [idle, working, blocked, finished]],
    ['silence', { type: 'silence' }, [idle, blocked, finished, maybe]],
    ['ack', { type: 'ack' }, [idle, working, blocked, maybe]],
    ['idle reminder', { type: 'hook', name: 'Notification', idleReminder: true }, [idle, blocked, finished, maybe]],
    // The menu may never show (another hook or the permission mode answers): only the notification blocks.
    ['PermissionRequest', { type: 'hook', name: 'PermissionRequest' }, live],
  ];
  for (const [label, event, froms] of unchanged) {
    for (const from of froms) {
      it(`${label} leaves ${from.status}/${from.reason} unchanged`, () => {
        expect(reduce('claude', from, event)).toEqual(from);
      });
    }
  }

  it('a tool hook from elsewhere in the same Claude does not hide a pending permission', () => {
    // Subagents and parallel tool calls keep reporting while the main prompt waits.
    expect(reduce('claude', blocked, { type: 'hook', name: 'PreToolUse' })).toEqual(blocked);
    expect(reduce('claude', blocked, { type: 'hook', name: 'PostToolUse' })).toEqual(blocked);
  });
  it('typing in a finished session does not hide it', () => {
    expect(reduce('claude', finished, { type: 'input' })).toEqual(finished);
  });
  it('an idle reminder does not resurface an acknowledged session', () => {
    expect(reduce('claude', idle, { type: 'hook', name: 'Notification', idleReminder: true })).toEqual(idle);
  });
  it('an ack leaves a possibly waiting session alone, so output still takes it back to working', () => {
    // Possibly waiting is a guess (a long think prints nothing too): looking at it must not settle it.
    const acked = reduce('claude', maybe, { type: 'ack' });
    expect(acked).toEqual(maybe);
    expect(reduce('claude', acked, { type: 'output' })).toEqual(working);
  });
  it('exited is terminal', () => {
    const events: StatusEvent[] = [
      { type: 'hook', name: 'Stop' },
      { type: 'hook', name: 'UserPromptSubmit' },
      { type: 'input' },
      { type: 'output' },
      { type: 'silence' },
      { type: 'ack' },
      { type: 'exit' },
    ];
    for (const e of events) expect(reduce('claude', exited, e)).toEqual(exited);
  });
});

describe('reduce (shell)', () => {
  const running: StatusState = { status: 'running', reason: null };
  it('a shell ignores everything but exit', () => {
    expect(reduce('shell', running, { type: 'silence' })).toEqual(running);
    expect(reduce('shell', running, { type: 'hook', name: 'Stop' })).toEqual(running);
    expect(reduce('shell', running, { type: 'input' })).toEqual(running);
  });
  it('a shell exits', () => {
    expect(reduce('shell', running, { type: 'exit' })).toEqual(exited);
  });
});

describe('reduce (agent, status from output)', () => {
  const typed: StatusEvent = { type: 'output', recentInput: true };
  it('starts idle', () => expect(initialState('agent')).toEqual(idle));
  it('works while it writes', () => {
    expect(reduce('agent', maybe, { type: 'output' })).toEqual(working);
    expect(reduce('agent', idle, typed)).toEqual(working);
  });
  it('a banner at launch or a redraw while idle calls for nobody', () => {
    let s = initialState('agent');
    s = reduce('agent', s, { type: 'output' });
    s = reduce('agent', s, { type: 'output', recentInput: false });
    expect(s).toEqual(idle);
    expect(reduce('agent', s, { type: 'silence' })).toEqual(idle);
  });
  it('real work after the user typed goes working, then needs the user', () => {
    let s = reduce('agent', idle, { type: 'input' });
    s = reduce('agent', s, typed);
    expect(s).toEqual(working);
    expect(reduce('agent', s, { type: 'silence' })).toEqual(maybe);
  });
  it('may be waiting once quiet', () => expect(reduce('agent', working, { type: 'silence' })).toEqual(maybe));
  it('is idle once the user has seen it, or typed', () => {
    expect(reduce('agent', maybe, { type: 'ack' })).toEqual(idle);
    expect(reduce('agent', maybe, { type: 'input' })).toEqual(idle);
  });
  it('ignores hooks, and typing while working or idle', () => {
    const events: StatusEvent[] = [{ type: 'hook', name: 'Stop' }, { type: 'hook', name: 'Notification' }];
    for (const from of [idle, working, maybe]) for (const e of events) expect(reduce('agent', from, e)).toEqual(from);
    for (const from of [idle, working]) expect(reduce('agent', from, { type: 'input' })).toEqual(from);
  });
  it('silence and ack outside their state change nothing', () => {
    expect(reduce('agent', idle, { type: 'silence' })).toEqual(idle);
    expect(reduce('agent', working, { type: 'ack' })).toEqual(working);
  });
  it('exits', () => expect(reduce('agent', working, { type: 'exit' })).toEqual(exited));
  it('does not change Claude Code: possibly waiting is not acked, and output still resumes it', () => {
    expect(reduce('claude', maybe, { type: 'ack' })).toEqual(maybe);
    expect(reduce('claude', maybe, { type: 'output' })).toEqual(working);
  });
});

describe('reduce (a tool that reports the end of its turns)', () => {
  it('is finished when its turn ends, whatever it was doing', () => {
    for (const from of live) expect(reduce('codex', from, { type: 'turn-end' })).toEqual(finished);
  });
  it('stays finished while it redraws its screen, or goes quiet', () => {
    expect(reduce('codex', finished, { type: 'output' })).toEqual(finished);
    expect(reduce('codex', finished, { type: 'silence' })).toEqual(finished);
  });
  it('is idle once the user types or marks it as seen', () => {
    expect(reduce('codex', finished, { type: 'input' })).toEqual(idle);
    expect(reduce('codex', finished, { type: 'ack' })).toEqual(idle);
  });
  it('works again once it writes after the user typed', () => {
    let s = reduce('codex', finished, { type: 'input' });
    s = reduce('codex', s, { type: 'output', recentInput: true });
    expect(s).toEqual(working);
  });
  it('a banner at launch calls for nobody, and a redraw after the turn does not clear the finish', () => {
    let s = initialState('codex');
    s = reduce('codex', s, { type: 'output' });
    expect(s).toEqual(idle);
    expect(reduce('codex', s, { type: 'silence' })).toEqual(idle);
    s = reduce('codex', finished, { type: 'output', recentInput: true });
    expect(s).toEqual(finished);
  });
  it('is otherwise followed from its output like any AI tool', () => {
    expect(reduce('codex', working, { type: 'output' })).toEqual(working);
    expect(reduce('codex', working, { type: 'silence' })).toEqual(maybe);
    expect(reduce('codex', maybe, { type: 'input' })).toEqual(idle);
  });
  it('a Claude session ends its turn the same way', () => expect(reduce('claude', working, { type: 'turn-end' })).toEqual(finished));
  it('a shell ignores it, and an exited session stays exited', () => {
    expect(reduce('shell', initialState('shell'), { type: 'turn-end' })).toEqual(initialState('shell'));
    expect(reduce('codex', exited, { type: 'turn-end' })).toEqual(exited);
  });
});
