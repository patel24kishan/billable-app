// Desktop smoke run only. src/main.js loads this chunk when the page was opened
// as index.html?smoke=1 (electron/main.js does that only with BILLABLE_SMOKE=1)
// AND the desktop sync bridge exists. It lets electron/smoke.js run one real
// engine sync through the IPC Drive proxy against the launcher's local fake Drive.
import { createSyncEngine } from './engine.js';
import { createDesktopSyncTransport, getDesktopSync } from './desktopBridge.js';

export function installSmokeHook(store, win = window) {
  win.__billableSmokeSync = {
    /** First sign-in "merge" on this profile + one full sync; returns a plain summary. */
    async runOnce() {
      const transport = createDesktopSyncTransport({ sync: getDesktopSync(win) });
      const engine = createSyncEngine({ store, transport, platform: 'desktop' });
      try {
        const status = await engine.connect({ mode: 'merge' });
        const files = await transport.listFiles({});
        return {
          state: status.state,
          enabled: status.enabled,
          pendingOps: status.pendingOps,
          lastError: status.lastError ? { code: status.lastError.code, message: status.lastError.message } : null,
          files: files.map((f) => f.name)
        };
      } finally {
        engine.stop();
      }
    }
  };
}
