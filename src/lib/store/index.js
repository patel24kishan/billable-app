// The app's single data seam. Screens get the store from here (via state.store)
// and never import a concrete adapter. The local IndexedDB store always runs
// through the sync wrapper (src/sync/syncStore.js): same API, and nothing
// extra happens while sync is disabled (the default). Sync controls are
// reached with getSyncControl(store), not through the Firestore-shaped API.
import { createLocalStore } from './localStore.js';
import { createSyncStore, getSyncControl } from '../../sync/syncStore.js';

export { getSyncControl };

export async function createStore(options = {}) {
  const local = await createLocalStore(options);
  return createSyncStore(local, options);
}
