// What the page may ask of the desktop app: to show its window, after a click on one of its
// notifications (the window may be hidden in the tray, which the page cannot undo itself), and to
// bring forward the window of a session shown on its own, and to paste (a right-click on a terminal on Windows).
// Nothing else crosses: no Node, no file system, no other message. CommonJS, as a sandboxed
// preload must be.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shellyardDesktop', {
  showWindow: () => ipcRenderer.send('shellyard:show-window'),
  showDetached: (id) => ipcRenderer.send('shellyard:show-detached', String(id)),
  // A right-click on a terminal pastes on Windows, as its terminals do: the app pastes for the
  // page, which then needs no permission to read the clipboard.
  paste: () => ipcRenderer.send('shellyard:paste'),
});
