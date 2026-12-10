import { describe, expect, it } from 'vitest';
import { ALT_V, CTRL_V, clearAfterCopy, copyText, ctrlCCopies, imagePasteKeys, isSecondaryClick, multiLinePasteQuestion, onServerMachine, pasteNeedsConfirm, rightClickAction, rightClickKeptFromProgram, watchClipboardRead } from '../../src/web/clipboard-keys.js';

const IMAGE = ['image/png'];
const base = { kind: 'claude' as const, types: IMAGE, hostname: 'localhost', isElectron: false, platform: 'Windows' };

describe('imagePasteKeys', () => {
  it('sends Alt+V to a Claude session on Windows and Ctrl+V elsewhere', () => {
    expect(imagePasteKeys(base)).toBe(ALT_V);
    expect(imagePasteKeys({ ...base, platform: 'Win32' })).toBe(ALT_V);
    expect(imagePasteKeys({ ...base, platform: 'macOS' })).toBe(CTRL_V);
    expect(imagePasteKeys({ ...base, platform: 'MacIntel' })).toBe(CTRL_V);
    expect(imagePasteKeys({ ...base, platform: 'Linux x86_64' })).toBe(CTRL_V);
    expect(imagePasteKeys({ ...base, platform: '' })).toBe(CTRL_V);
  });

  it('leaves the paste of a shell alone', () => {
    expect(imagePasteKeys({ ...base, kind: 'shell' })).toBeNull();
    expect(imagePasteKeys({ ...base, kind: undefined })).toBeNull();
  });

  it('pastes text as text, even next to an image', () => {
    expect(imagePasteKeys({ ...base, types: ['text/plain'] })).toBeNull();
    expect(imagePasteKeys({ ...base, types: ['text/plain', 'image/png'] })).toBeNull();
    expect(imagePasteKeys({ ...base, types: ['image/png', 'text/html', 'text/plain'] })).toBeNull();
  });

  it('ignores a copy of files, which has no image type', () => {
    expect(imagePasteKeys({ ...base, types: ['Files'] })).toBeNull();
    expect(imagePasteKeys({ ...base, types: [] })).toBeNull();
  });

  it('takes an image next to a bare Files type', () => {
    expect(imagePasteKeys({ ...base, types: ['Files', 'image/jpeg'] })).toBe(ALT_V);
  });

  it('only on the server machine: loopback addresses or the desktop app', () => {
    for (const hostname of ['localhost', 'LOCALHOST', 'shellyard.localhost', '127.0.0.1', '[::1]']) {
      expect(imagePasteKeys({ ...base, hostname })).toBe(ALT_V);
    }
    for (const hostname of ['192.168.1.20', 'devbox', 'localhost.example.com', 'mylocalhost']) {
      expect(imagePasteKeys({ ...base, hostname })).toBeNull();
      expect(imagePasteKeys({ ...base, hostname, isElectron: true })).toBe(ALT_V);
      expect(imagePasteKeys({ ...base, hostname, isElectron: true, platform: 'macOS' })).toBe(CTRL_V);
    }
  });
});

describe('onServerMachine', () => {
  it('knows the loopback names', () => {
    expect(onServerMachine('localhost', false)).toBe(true);
    expect(onServerMachine('a.b.localhost', false)).toBe(true);
    expect(onServerMachine('10.0.0.5', false)).toBe(false);
    expect(onServerMachine('10.0.0.5', true)).toBe(true);
  });
});

describe('clearAfterCopy', () => {
  /** Runs scheduled work only when asked, as the event loop would after the key press. */
  function queue(): { schedule: (fn: () => void) => void; run: () => void } {
    const pending: Array<() => void> = [];
    return {
      schedule: (fn) => pending.push(fn),
      run: () => {
        while (pending.length) pending.shift()!();
      },
    };
  }

  it('clears after the copy event, not before, and only once', () => {
    const target = new EventTarget();
    const q = queue();
    let cleared = 0;
    clearAfterCopy(target, () => cleared++, q.schedule);
    target.dispatchEvent(new Event('copy'));
    expect(cleared).toBe(0);
    q.run();
    expect(cleared).toBe(1);
    target.dispatchEvent(new Event('copy'));
    q.run();
    expect(cleared).toBe(1);
  });

  it('clears when no copy event comes', () => {
    const q = queue();
    let cleared = 0;
    clearAfterCopy(new EventTarget(), () => cleared++, q.schedule);
    q.run();
    expect(cleared).toBe(1);
  });

  it('clears without a target', () => {
    const q = queue();
    let cleared = 0;
    clearAfterCopy(undefined, () => cleared++, q.schedule);
    q.run();
    expect(cleared).toBe(1);
  });
});

describe('copyText', () => {
  it('uses the clipboard API when the page has it', async () => {
    const written: string[] = [];
    const clipboard = { writeText: async (t: string) => void written.push(t) } as unknown as Clipboard;
    let fellBack = false;
    expect(await copyText('hello', () => (fellBack = true), clipboard)).toBe(true);
    expect(written).toEqual(['hello']);
    expect(fellBack).toBe(false);
  });

  it('falls back to the copy command without it', async () => {
    let fellBack = false;
    const fallback = (): boolean => {
      fellBack = true;
      return true;
    };
    expect(await copyText('hello', fallback, null)).toBe(true);
    expect(fellBack).toBe(true);
    expect(await copyText('hello', () => false, null)).toBe(false);
  });

  it('tries the copy command when the clipboard is refused, and says when nothing was copied', async () => {
    const refused = { writeText: async () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } as unknown as Clipboard;
    let fellBack = 0;
    expect(await copyText('hello', () => (fellBack++, true), refused)).toBe(true);
    expect(await copyText('hello', () => (fellBack++, false), refused)).toBe(false);
    expect(
      await copyText(
        'hello',
        () => {
          throw new Error('no copy command');
        },
        refused,
      ),
    ).toBe(false);
    expect(fellBack).toBe(2);
  });
});

describe('imagePasteKeys with what Chromium reports for a picture', () => {
  it('takes the picture from the item types, `types` itself saying only "Files"', () => {
    // A screenshot on the clipboard: types ['Files'], items [{ kind: 'file', type: 'image/png' }].
    expect(imagePasteKeys({ kind: 'claude', types: ['Files', 'image/png'], hostname: 'x.localhost', isElectron: false, platform: 'Win32' })).toBe('\x1bv');
  });
});

describe('rightClickAction', () => {
  it('copies the selection, or pastes, on Windows, as its terminals do; Shift opens the menu', () => {
    expect(rightClickAction({ platform: 'Windows', hasSelection: true, shiftKey: false })).toBe('copy');
    expect(rightClickAction({ platform: 'Win32', hasSelection: false, shiftKey: false })).toBe('paste');
    expect(rightClickAction({ platform: 'Windows', hasSelection: true, shiftKey: true })).toBe('menu');
  });
  it('leaves the menu to macOS and Linux, as their terminals show one', () => {
    for (const platform of ['macOS', 'MacIntel', 'Linux', 'Linux x86_64', '']) {
      expect(rightClickAction({ platform, hasSelection: true, shiftKey: false })).toBe('menu');
      expect(rightClickAction({ platform, hasSelection: false, shiftKey: false })).toBe('menu');
    }
  });
  it('leaves the menu where the page cannot paste (plain http on a LAN address), but still copies', () => {
    expect(rightClickAction({ platform: 'Windows', hasSelection: false, shiftKey: false, canPaste: false })).toBe('menu');
    expect(rightClickAction({ platform: 'Windows', hasSelection: true, shiftKey: false, canPaste: false })).toBe('copy');
    expect(rightClickAction({ platform: 'Windows', hasSelection: false, shiftKey: false, canPaste: true })).toBe('paste');
  });
  it('leaves the click to the program in the terminal that takes the mouse, with no menu; Shift opens the menu', () => {
    for (const platform of ['Windows', 'macOS', 'Linux']) {
      expect(rightClickAction({ platform, hasSelection: false, shiftKey: false, programHasMouse: true })).toBe('program');
      expect(rightClickAction({ platform, hasSelection: true, shiftKey: false, programHasMouse: true })).toBe('program');
      expect(rightClickAction({ platform, hasSelection: false, shiftKey: true, programHasMouse: true })).toBe('menu');
    }
  });
});

describe('ctrlCCopies', () => {
  it('is the browser\'s copy key everywhere but on Apple systems, where it is Cmd+C', () => {
    for (const platform of ['Windows', 'Win32', 'Linux', 'Linux x86_64', '']) expect(ctrlCCopies(platform)).toBe(true);
    for (const platform of ['macOS', 'MacIntel', 'iPad', 'iPhone']) expect(ctrlCCopies(platform)).toBe(false);
  });

  it('is not with Shift, which no browser takes for a copy: the text is copied by the page', () => {
    for (const platform of ['Windows', 'Linux x86_64', 'macOS']) expect(ctrlCCopies(platform, true)).toBe(false);
  });
});

describe('watchClipboardRead', () => {
  const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('follows what the browser says of reading the clipboard', async () => {
    const status = Object.assign(new EventTarget(), { state: 'prompt' });
    const asked: unknown[] = [];
    const refused = watchClipboardRead({
      query: (d) => {
        asked.push(d);
        return Promise.resolve(status as unknown as PermissionStatus);
      },
    });
    expect(refused()).toBe(false);
    await settled();
    expect(asked).toEqual([{ name: 'clipboard-read' }]);
    expect(refused()).toBe(false);
    status.state = 'denied';
    status.dispatchEvent(new Event('change'));
    expect(refused()).toBe(true);
    status.state = 'granted';
    status.dispatchEvent(new Event('change'));
    expect(refused()).toBe(false);
  });

  it('takes a browser that cannot say for one that does not refuse', async () => {
    expect(watchClipboardRead(undefined)()).toBe(false);
    const unknown = watchClipboardRead({ query: () => Promise.reject(new TypeError('no such permission')) });
    const throwing = watchClipboardRead({
      query: () => {
        throw new TypeError('no such permission');
      },
    });
    await settled();
    expect(unknown()).toBe(false);
    expect(throwing()).toBe(false);
  });
});

describe('rightClickKeptFromProgram', () => {
  it('keeps a Shift+right press from a program that takes the mouse', () => {
    expect(rightClickKeptFromProgram({ button: 2, shiftKey: true, programHasMouse: true })).toBe(true);
  });
  it('leaves every other press alone', () => {
    expect(rightClickKeptFromProgram({ button: 2, shiftKey: false, programHasMouse: true })).toBe(false);
    expect(rightClickKeptFromProgram({ button: 2, shiftKey: true, programHasMouse: false })).toBe(false);
    expect(rightClickKeptFromProgram({ button: 0, shiftKey: true, programHasMouse: true })).toBe(false);
    expect(rightClickKeptFromProgram({ button: 0, shiftKey: true, ctrlKey: true, platform: 'Windows', programHasMouse: true })).toBe(false);
  });
  it('takes Shift+Ctrl+click on a Mac for a Shift+right-click', () => {
    expect(rightClickKeptFromProgram({ button: 0, shiftKey: true, ctrlKey: true, platform: 'macOS', programHasMouse: true })).toBe(true);
    expect(rightClickKeptFromProgram({ button: 0, shiftKey: false, ctrlKey: true, platform: 'macOS', programHasMouse: true })).toBe(false);
  });
});

describe('isSecondaryClick', () => {
  it('is the right button anywhere, and Ctrl+click on a Mac only', () => {
    expect(isSecondaryClick({ button: 2, ctrlKey: false, platform: 'Windows' })).toBe(true);
    expect(isSecondaryClick({ button: 0, ctrlKey: true, platform: 'MacIntel' })).toBe(true);
    expect(isSecondaryClick({ button: 0, ctrlKey: true, platform: 'Windows' })).toBe(false);
    expect(isSecondaryClick({ button: 0, ctrlKey: false, platform: 'macOS' })).toBe(false);
  });
});

describe('pasteNeedsConfirm', () => {
  it('asks before text of several lines reaches a shell without bracketed paste', () => {
    expect(pasteNeedsConfirm({ text: 'foo\nrm -r x', bracketedPaste: false, warn: true })).toBe(true);
    expect(pasteNeedsConfirm({ text: 'foo\r\n', bracketedPaste: false, warn: true })).toBe(true);
  });
  it('lets one line, a bracketed paste, or a switched-off question through', () => {
    expect(pasteNeedsConfirm({ text: 'foo bar', bracketedPaste: false, warn: true })).toBe(false);
    expect(pasteNeedsConfirm({ text: 'a\nb', bracketedPaste: true, warn: true })).toBe(false);
    expect(pasteNeedsConfirm({ text: 'a\nb', bracketedPaste: false, warn: false })).toBe(false);
  });
  it('counts the lines in its question', () => {
    expect(multiLinePasteQuestion('a\r\nb\nc\n')).toMatch(/these 3 lines/);
    expect(multiLinePasteQuestion('a\n')).toMatch(/this line, with its line break/);
  });
});
