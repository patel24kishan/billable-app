// Preload (sandboxed, CommonJS). Exposes one tiny bridge to the page and
// nothing else: no ipcRenderer, no Node APIs. The main process validates
// every request again (electron/fileSave.js, electron/syncIpc.js,
// electron/driveProxy.js). Google tokens and the client secret never reach
// the page: sync calls return only { email }, status booleans or { status, body }.
const { contextBridge, ipcRenderer } = require('electron');

// The only IPC primitive the page can reach, and only for these channels.
const invoke = (channel, arg) => ipcRenderer.invoke(channel, arg);

// Copy only the descriptor fields main accepts (main validates them strictly).
function driveDescriptor(d) {
  if (!d || typeof d !== 'object') return d;
  return { method: d.method, path: d.path, query: d.query, headers: d.headers, body: d.body };
}

contextBridge.exposeInMainWorld('billableDesktop', {
  /** saveFile({ filename, data: ArrayBuffer|Uint8Array }) -> { saved: true, path } | { canceled: true } */
  saveFile(request) {
    const req = request && typeof request === 'object'
      ? { filename: request.filename, data: request.data }
      : request;
    return invoke('billable:save-file', req);
  },
  /** Google Drive sync (src/sync/desktopBridge.js). */
  sync: {
    /** -> { email } (opens Google's consent page in the system browser) */
    signIn() {
      return invoke('billable:sync:signIn');
    },
    /** -> { signedIn: false } */
    signOut() {
      return invoke('billable:sync:signOut');
    },
    /** -> { signedIn, email, configured, persisted } */
    status() {
      return invoke('billable:sync:status');
    },
    /** driveRequest({ method, path, query, headers, body }) -> { status, body } */
    driveRequest(descriptor) {
      return invoke('billable:sync:driveRequest', driveDescriptor(descriptor));
    }
  }
});
