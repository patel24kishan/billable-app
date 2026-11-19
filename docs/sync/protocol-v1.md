# Billable sync protocol, version 1

This document specifies how Billable clients (the web app, the desktop app, and later native Android/Kotlin and iOS/Swift apps) keep their data in sync through the user's own Google Drive. A client that follows this document and passes the conformance vectors in [`vectors/`](vectors/) produces the same data as every other client.

The JavaScript code in `src/sync/` is the **reference implementation**. Each section ends with a "Reference implementation" note that names the module to read when something here is unclear. If this document and the reference implementation disagree, report it; do not quietly follow either one. Known disagreements and limits are listed in [section 17](#17-open-issues).

Contents

1. [Scope and conventions](#1-scope-and-conventions)
2. [Storage and authorization](#2-storage-and-authorization)
3. [Record model](#3-record-model)
4. [Hybrid logical clock (HLC)](#4-hybrid-logical-clock-hlc)
5. [Ops](#5-ops)
6. [Local change capture and the merge rule](#6-local-change-capture-and-the-merge-rule)
7. [Receipts on the wire (blobs)](#7-receipts-on-the-wire-blobs)
8. [Drive file layout and file formats](#8-drive-file-layout-and-file-formats)
9. [Push](#9-push)
10. [Pull](#10-pull)
11. [Compaction, cleanup and tombstone pruning](#11-compaction-cleanup-and-tombstone-pruning)
12. [Connect and disconnect](#12-connect-and-disconnect)
13. [Errors, backoff and polling](#13-errors-backoff-and-polling)
14. [Duplicate invoice numbers](#14-duplicate-invoice-numbers)
15. [Security](#15-security)
16. [Versioning](#16-versioning)
17. [Open issues](#17-open-issues)
18. [Conformance vectors](#18-conformance-vectors)

---

## 1. Scope and conventions

### 1.1 Goals
- Every device keeps a **full local copy** of the user's data and works fully offline. Sync is optional and off by default.
- A change made on one device shows up on the others within seconds while they are open (polling, about 5 s).
- **No server of ours.** Google Drive's hidden app folder carries the data between devices, and Google Sign-In secures it.
- Every client converges to the same data, whatever order changes arrive in, how often they are delivered, and how far apart the device clocks are.
- The protocol is simple enough to port line by line to Kotlin and Swift.

### 1.2 Non-goals
- Real-time push. Drive cannot notify a client without a server, so clients poll.
- Field-level merging. The unit of conflict is the whole document: the last writer wins.
- Syncing transient device state. The running timer stays on its own device; only the saved time entry syncs.
- Sharing between different Google accounts, and end-to-end encryption beyond what Google Drive provides.
- Keeping a version history. Superseded versions are discarded.

### 1.3 Terms
The key words MUST, MUST NOT, REQUIRED, SHALL, SHALL NOT, SHOULD, SHOULD NOT, RECOMMENDED, MAY and OPTIONAL are to be read as in RFC 2119.

| Term | Meaning |
|---|---|
| doc | One JSON object stored under a path `<collection>/<id>` (Firestore-like). |
| synced doc | A doc whose path is synced (section 3.1). |
| op | One change to one synced doc: a put (the doc is now X) or a delete (section 5). |
| outbox | This device's local, ordered queue of ops not yet written to Drive. |
| tombstone | A local record `{ collection, id, hlc }` that a doc was deleted at clock `hlc`. |
| batch | An immutable Drive file holding ops of one device (`ops-<deviceId>-<seq>.json`). |
| snapshot | A Drive file holding the full state at some point (`snapshot-<n>.json`). |
| JSON size | The number of bytes of the compact JSON text (no insignificant whitespace) encoded as UTF-8. |

All JSON on Drive is UTF-8, compact, and parsed with unknown fields ignored. All times on Drive and in docs are ISO 8601 UTC strings with milliseconds, such as `2025-11-19T11:00:00.000Z`, unless stated otherwise. Clocks (`_hlc`, `hlc`) are HLC strings (section 4).

> Reference implementation: `src/sync/` (pure JavaScript, no DOM). Tests: `tests/integration/sync*.test.js`, `tests/unit/sync*.test.js`.

---

## 2. Storage and authorization

### 2.1 appDataFolder
All protocol files live in the Google Drive **appDataFolder** space of the signed-in account. It is a hidden folder: the user cannot see it in the Drive UI, and only the OAuth client project that created it can read it. Every client of one Google Cloud project (desktop, web, Android, iOS client IDs) sees the same folder.

- A client MUST use only the appDataFolder space (`spaces=appDataFolder`, `parents: ["appDataFolder"]`).
- File names are NOT unique on Drive: two devices may create files with the same name. A client MUST address files by Drive file id, and MUST tolerate duplicate names.
- Files are listed with `trashed = false`. A trashed file counts as removed.

### 2.2 Scopes
A client MUST request exactly these OAuth scopes: `https://www.googleapis.com/auth/drive.appdata`, `openid`, `email`.

`drive.appdata` is a non-sensitive scope. It gives access to this app's hidden folder only, never to the user's other Drive files, and needs only basic Google verification. `openid email` shows the user which account is connected.

### 2.3 Drive REST calls
A client SHOULD make exactly these Drive v3 calls. The desktop proxy (section 15) allows nothing else.

| Purpose | Request |
|---|---|
| List files | `GET /drive/v3/files?spaces=appDataFolder&q=trashed = false[ and name contains '<prefix>']&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime,size)[&pageToken=…]`; follow `nextPageToken` until it is absent. `contains` is not a prefix match, so the client MUST also keep only names that start with the prefix. |
| Read a file | `GET /drive/v3/files/<id>?alt=media`, then parse the body as JSON. A body that is not JSON is an error (code `bad_content`, retried with backoff). |
| Create a file | `POST /upload/drive/v3/files?uploadType=multipart&fields=id,name` with `multipart/related`: part 1 is the metadata `{"name":…,"parents":["appDataFolder"],"mimeType":"application/json"}`, part 2 is the content JSON, both `application/json; charset=UTF-8`. This always creates a new file. It MUST NOT be retried automatically on 5xx, because a retry could create a duplicate. |
| Update a file | `PATCH /upload/drive/v3/files/<id>?uploadType=media&fields=id`, with a JSON body and `Content-Type: application/json; charset=UTF-8`. Only device files are updated. |
| Delete a file | `DELETE /drive/v3/files/<id>`; this deletes the file permanently. |
| Start token | `GET /drive/v3/changes/startPageToken?spaces=appDataFolder` → `startPageToken`. |
| Changes | `GET /drive/v3/changes?pageToken=<t>&spaces=appDataFolder&pageSize=1000&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,modifiedTime,trashed))`. A change counts as removed when `removed` is true or `file.trashed` is true. |

Every request carries `Authorization: Bearer <access token>`. On HTTP 401 the client MUST refresh the access token once and retry once. A second 401, or a failed refresh, is the error `auth`. Idempotent GET requests (list, read, start token, changes) MAY be retried once on 5xx. Error codes are in section 13.

> Reference implementation: `src/sync/driveRest.js` (REST), `src/sync/transport.js` (the `DriveTransport` interface and error codes), `src/sync/googleWebAuth.js` and `electron/googleAuth.js` (scopes), `docs/sync/google-cloud-setup.md` (console setup).

---

## 3. Record model

### 3.1 Synced and local-only paths
A doc path is `<collection>/<id>`. The id MUST be a non-empty string without `/`.

**Synced** (and nothing else):

| Path | Content |
|---|---|
| `clients/<id>` | a client |
| `entries/<id>` | a saved time entry |
| `expenses/<id>` | an expense, optionally with a receipt |
| `invoices/<id>` | an issued invoice (a frozen snapshot of its lines, receipts and totals) |
| `settings/main` | the business settings (rate, currency, tax, `nextInvoiceNumber`, …) |

**Local-only**: never put into an op, and never changed by a remote op. This covers every other path, in particular:

| Path | Content |
|---|---|
| `state/timer` | the running timer of this device. **Never synced**: only the time entry saved from it syncs. |
| `settings/<anything but main>` | device preferences |
| `local/device` | `{ deviceId, name, createdAt }`, this device's identity |
| `local/sync` | `{ enabled }`, whether sync is on for this device |
| `local/syncEngine` | the engine's bookkeeping (section 10.1) |
| `sync_outbox/<seq>` | the outbox |
| `sync_tombstones/<collection>\|<id>` | tombstones |
| `local_blobs/<sha256>` | downloaded receipt images (section 7) |
| any other collection, any nested path | ignored by sync |

The rule is: `isSynced(collection, id)` is true if and only if `id` is a non-empty string without `/` and either `collection ∈ {clients, entries, expenses, invoices}`, or `collection = settings` and `id = main`.

### 3.2 Field conventions
- A doc is a JSON object. A client MUST store and forward the complete object, **including fields it does not know**. A remote put replaces the whole doc with `op.data`; there is no field merge.
- `createdAt` and `updatedAt` are ISO strings stamped by the app on local writes. They are informational only and MUST NOT be used for conflict resolution.
- `_hlc` (string) is the HLC of the last write to this doc. Every synced doc carries it once sync has been enabled on the device that wrote it. A doc without `_hlc` (written while sync was off) sorts below every clock.
- `schemaVersion` (integer, currently `1`) is the record shape version. A client MUST stamp it on every synced doc it writes locally while sync is enabled. A client applying a remote put MUST store it exactly as received and MUST NOT stamp or change it. Adding optional fields does not change `schemaVersion`.
- Per-collection fields are documented in [`docs/architecture/data-model.md`](../architecture/data-model.md). The fields that matter to sync are the receipt fields (section 7): on expenses `receiptData` (an inline data URL, never sent), `receiptRef`, `receiptType`, `receiptW`, `receiptH`, and on invoices `receipts[]` entries `{ title, dataUrl | ref, type, width, height }`.

> Reference implementation: `src/lib/schema.js` (`isSyncedPath`, `SCHEMA_VERSION`, `DOCS`, `SYNC_COLLECTIONS`), `src/sync/device.js` (identity), `src/lib/store/localStore.js` (stamping). Vectors: `merge.json` (`local-only-paths-ignored-by-apply-remote`, `settings-main-synced-other-settings-local`, `remote-put-hlc-overrides-data`).

---

## 4. Hybrid logical clock (HLC)

### 4.1 Device id
Each device has a `deviceId` of 16 lowercase hex characters (64 random bits), created once and stored in `local/device`. It is never synced and never reused. Clocks require a non-empty `deviceId` without whitespace. A client SHOULD use the 16-hex form.

### 4.2 Encoding
```
<wall: 13 decimal digits, zero-padded>-<counter: 6 decimal digits, zero-padded>-<deviceId>
e.g. 1763550000000-000003-9f2c4a1b7e0d3c55
```
`wall` is milliseconds since the Unix epoch (13 digits last until the year 2286). `counter` is 0..999999.

**Parsing** MUST match `^(\d{13})-(\d{6})-(.+)$` exactly. The deviceId is everything after the second `-` and may itself contain `-`. Anything else (wrong widths, missing parts, a non-string) is not a clock.

**Ordering**: clocks are compared as plain strings by code unit (byte order for ASCII). Because the widths are fixed, this is the order of wall, then counter, then deviceId. A missing value (absent, null, `""`) sorts before every clock. Two different devices can never produce equal strings, so every tie is broken, deterministically, by deviceId.

### 4.3 Clock state and rules
A clock holds `(l, c)`: the last issued wall and counter. `pt` is the physical clock reading: `floor(now_ms)`, with 0 if the reading is not finite or ≤ 0, and capped at 9999999999999.

```
tick():
  if pt > l: l = pt; c = 0
  else:      c = c + 1
  overflow(); return encode(l, c, deviceId)

receive(r):                      // r = a remote HLC string
  if r does not parse, or r.wall > pt + 86400000: return tick()   // future clip (24 h)
  nl = max(l, r.wall, pt)
  if nl == l and nl == r.wall:  c = max(c, r.counter) + 1
  else if nl == l:              c = c + 1
  else if nl == r.wall:         c = r.counter + 1
  else:                         c = 0
  l = nl; overflow(); return encode(l, c, deviceId)

overflow():  if c > 999999: l = l + 1; c = 0

peek(): encode(l, c, deviceId)     // no change
```
- The clock never goes backwards. While the wall clock is behind `l`, only the counter grows.
- **Future clip.** A remote wall more than 24 h ahead of `pt` is not adopted: `receive` behaves exactly like `tick`. Exactly 24 h ahead is still adopted. The remote op itself is still compared and applied by its full string (section 6.2). A local write to a doc whose clock is that far ahead therefore cannot use the clock value alone; it takes the successor of the doc's clock (6.1).
- **Successor.** `successor(h, deviceId)` = `encode(h.wall, h.counter + 1, deviceId)`, or `encode(h.wall + 1, 0, deviceId)` when `h.counter + 1 > 999999`. It is always greater than `h`, whatever the two deviceIds are. It is a pure function: it does not change any clock's `(l, c)`.
- A clock created with a previous value `last` starts at `(last.wall, last.counter)`. A malformed `last` is ignored and the clock starts at `(0, 0)`.

### 4.4 Clock initialisation on a device
The clock is not stored separately. Before its first use after start (the first local write, remote apply, bootstrap or `peek`), a client MUST build it like this, so it never repeats or goes below a value it has already stored:

1. Collect every clock stored on the device: `_hlc` of every synced doc (including `settings/main`), the `hlc` of every tombstone, and the `hlc` of every outbox op. Ignore malformed values.
2. `own` = the maximum of those whose deviceId is this device **and whose wall is at most `pt + 86400000`**; create the clock with `last = own` (or none). An own clock more than 24 h ahead can only be a successor issued by the local-write rule (6.1) for a far-future doc, because the clock itself never adopts a wall more than 24 h ahead of the `pt` it saw. It is skipped so that a restart does not jump to the far-future wall. (Only if the wall clock went back by more than 24 h could a genuine own value be skipped; local writes still beat their doc's clock by 6.1 in that case.)
3. `top` = the maximum of all of them. If `top > own`, call `receive(top)` once, at the current physical time (with the future clip).

A client that rebuilds the clock while running (for example after reloading its local data, 9.5) MUST also include the clock's previous value in `own`, so the clock never goes back within a session.

> Reference implementation: `src/sync/hlc.js` (`createHlc`, `encodeHlc`, `parseHlc`, `compareHlc`, `successorHlc`), `src/sync/syncStore.js` (`ensureClock`). Vectors: `hlc.json` (all), `merge.json` (`clock-restart-from-own-last-value`, `local-write-beats-remote-doc-ahead-in-time`, `future-clip-successor-not-adopted-on-restart`).

---

## 5. Ops

### 5.1 Format
One op describes one change to one synced doc:

| Field | Type | Required | Meaning |
|---|---|---|---|
| `v` | number | yes | Protocol version; exactly `1`. |
| `opId` | string | yes | Non-empty and unique per op. Local ops use 16 random lowercase hex chars. Snapshot ops use `s<n>-<deviceId>-<i>`. Receivers MUST NOT interpret it. It is used only to acknowledge outbox entries. |
| `deviceId` | string | yes | Non-empty: the device that **published** the op. This is usually, but not always, the device in `hlc`. Bootstrap and snapshots re-publish other devices' clocks. |
| `hlc` | string | yes | A valid HLC: the doc's `_hlc` after this write. |
| `collection` | string | yes | `clients`, `entries`, `expenses`, `invoices` or `settings`. |
| `id` | string | yes | The doc id (`main` for settings). |
| `kind` | string | yes | `put` (the doc is now `data`) or `delete` (the doc is gone). |
| `data` | object | put only | The complete resulting doc (including `createdAt`, `updatedAt`, `_hlc` equal to `hlc`, and `schemaVersion`), in wire form (section 7). Absent on delete. |

Example:
```json
{"v":1,"opId":"3f9a0c7d12e4b6a8","deviceId":"9f2c4a1b7e0d3c55","hlc":"1763550000000-000000-9f2c4a1b7e0d3c55",
 "collection":"clients","id":"id_k3x9","kind":"put",
 "data":{"name":"Acme","createdAt":"2025-11-19T11:00:00.000Z","updatedAt":"2025-11-19T11:00:00.000Z",
         "_hlc":"1763550000000-000000-9f2c4a1b7e0d3c55","schemaVersion":1}}
```

### 5.2 Validity
A received op is **well-formed** if and only if: it is a JSON object; `v === 1` (the number); `opId` and `deviceId` are non-empty strings; `hlc` parses (4.2); `collection` and `id` are strings; and either `kind === "put"` with `data` a JSON object (not an array, not null), or `kind === "delete"`. A receiver MUST ignore an op that is not well-formed, or whose path is not synced (3.1). Ignoring means no state change and no clock change.

> Reference implementation: `src/sync/syncStore.js` (`isValidOp`, the `SyncOp` typedef). Vectors: `merge.json` (`malformed-remote-ops-ignored`, `local-only-paths-ignored-by-apply-remote`).

---

## 6. Local change capture and the merge rule

### 6.1 Local writes while sync is enabled
For every local write (put or delete) to a **synced** path:

1. `current = max(doc._hlc, tombstone.hlc)` for that path (missing values sort lowest).
2. **Local-write clock rule.** A local write MUST get an `hlc` strictly greater than `current`:
   ```
   h = receive(current) if current exists, else tick()
   if current exists and h <= current:
       h = successor(current, this deviceId)    // 4.3: same wall, counter + 1, rolls over at 999999
   hlc = h
   ```
   `h <= current` happens only when `current` is more than 24 h ahead of this device's physical clock (the future clip turns `receive` into `tick`). The successor is used for **this write only**. The device clock keeps the value that `receive`/`tick` just gave it and is never moved to the far-future wall, so the skew protection of 4.3 stays. What is persisted: the successor exists only as that doc's `_hlc` (or tombstone `hlc`) and in the write's outbox op. The clock state is not stored separately (4.4); it stays near this device's wall time, and 4.4 skips such own far-future values when it rebuilds the clock after a restart. The clock stays monotonic for this device: `(l, c)` only ever grows. Repeated writes to the same far-future doc take successive successors (counter 1, 2, 3, … at that wall), so each beats the one before. A write to another doc uses the normal clock. Remote ops are unaffected (6.2).
3. Put: store the doc with `_hlc = hlc` and `schemaVersion = 1`, and remove the path's tombstone if there is one. Delete: remove the doc and record the tombstone `{ collection, id, hlc }`.
4. Append the op (put with the full stored doc, or delete without data) to the outbox.

Steps 3 and 4 MUST be one atomic local transaction. The outbox order MUST be the write order. Writes to local-only paths are stored exactly as given: no `_hlc`, no `schemaVersion`, no op.

### 6.2 Applying a remote op (the merge rule)
For a well-formed op on a synced path:

1. `receive(op.hlc)` on this device's clock. This always happens, even if the op then loses.
2. `current = max(doc._hlc, tombstone.hlc)`. A doc without `_hlc` and a missing tombstone count as lowest.
3. If `op.hlc <= current` (string order, section 4.2): the op **loses**. Nothing changes, and the result is `false`. Equal strings mean it is the same op, so re-applying an op is a no-op (**idempotent**).
4. Otherwise the op **wins**, and the result is `true`:
   - **put**: the doc becomes a copy of `op.data` with `_hlc` set to `op.hlc` (whatever `data._hlc` said). The path's tombstone is removed. A put newer than a delete therefore re-creates the doc.
   - **delete**: the doc is removed (if present) and the tombstone `{ collection, id, hlc: op.hlc }` is recorded, even when the doc never existed here. A put older than the delete can therefore never resurrect it.
5. A remote op MUST NOT be written to the outbox. Applying a remote op never creates an op.

Because the winner per doc is the maximum `hlc` over all ops ever seen, the final state does not depend on delivery order or duplicates.

### 6.3 Local writes while sync is disabled
Sync is off by default. With sync disabled, a client MUST NOT write outbox entries. To keep a later bootstrap correct:
- A put to a doc that has `_hlc` stores the given data **without** `_hlc`. A later bootstrap then gives the offline edit a fresh clock. Other fields, including `schemaVersion`, are kept as given. A put to a doc without `_hlc` is stored exactly as given.
- A delete of a doc that has `_hlc` records a tombstone whose `hlc` follows the local-write clock rule (6.1 step 2) with `current = max(doc._hlc, tombstone.hlc)`, so the delete is re-published later, above the version it removed. A delete of a never-synced doc records nothing.

### 6.4 Tombstones
A tombstone is local data (`sync_tombstones/<collection>|<id>`), never synced as such. Deletes travel as delete ops, and snapshots carry them as delete ops. Tombstones are pruned only under the conditions in 11.4.

> Reference implementation: `src/sync/syncStore.js` (write hook, `localWriteHlc`, `applyRemote`, `listTombstones`, `removeTombstones`). Vectors: `merge.json`; for the local-write rule `local-write-beats-remote-doc-ahead-in-time`, `future-clip-local-write-beats-current`, `future-clip-successor-counter-overflow`, `future-clip-tombstone-ahead`, `future-clip-repeated-local-writes`, `future-clip-other-doc-uses-normal-clock` and `future-clip-disabled-delete-tombstone`.

---

## 7. Receipts on the wire (blobs)

Receipt images are large, so ops never carry them.

### 7.1 Wire substitution
The outbox keeps the plain local doc. When an op is written to Drive (a batch at push time, or a snapshot), it is first converted to its **wire form**. The input op is never modified:

- **Expense put whose `data` has the key `receiptData`**: remove `receiptData`. If it was a non-empty string, set `receiptRef = sha256(receiptData)` and upload the blob. If it was null or `""` (receipt removed), set `receiptRef: null`. `receiptType`, `receiptW` and `receiptH` stay as they are.
- **Expense put without a `receiptData` key** (for example a doc received from Drive that only has `receiptRef`): unchanged.
- **Invoice put with `data.receipts` an array in which at least one entry has a non-empty string `dataUrl`**: each such entry becomes the same entry without `dataUrl` and with `ref = sha256(dataUrl)`. Other entries (only a `ref`, an empty `dataUrl`, null) pass through unchanged. One blob is uploaded per distinct hash, in first-seen order.
- Everything else (deletes, other collections, even if they contain a `receiptData` field) is unchanged.

A device that applies a remote expense gets `receiptRef` and no `receiptData`; a remote invoice keeps only `ref`s. It resolves the image from its local cache, or downloads it.

### 7.2 The hash
`sha256(s)` is the **lowercase hex SHA-256 of the UTF-8 bytes of the data URL string itself**, for example of the 34 bytes `data:image/png;base64,iVBORw0KGgo=`. It is NOT the hash of the decoded image bytes. A valid ref is exactly 64 lowercase hex characters.

### 7.3 Blob files
A blob is stored once per hash as `blob-<sha256>.json`:

| Field | Type | Meaning |
|---|---|---|
| `v` | number | `1` |
| `sha256` | string | The 64 lowercase hex hash (equal to the name). |
| `type` | string \| null | MIME type (`receiptType` / entry `type`); null if it is not a string. |
| `dataUrl` | string | The data URL (`data:<mime>;base64,…`). |

- Blob files MUST be created **before** the batch or snapshot that references them. Before uploading, the client lists `blob-` files (at most once per sync cycle) and creates only the missing ones. If the device only has the bytes in its local cache, it re-uploads them the same way when they are missing. Creating the same blob twice is harmless.
- Blob files are immutable, and are never deleted because a receipt was removed or replaced, since another device may still reference them. Only garbage collection deletes them (11.3).
- **Download is lazy.** After a successful pull, expenses with a `receiptRef`, no inline `receiptData` and no cached copy are downloaded in the background (2 at a time) into the local-only cache `local_blobs/<sha256>`. Invoice receipt blobs are downloaded only when the invoice PDF is rebuilt. A downloaded blob MUST be verified before it is cached: `v === 1`, `sha256` is a valid hash equal to the requested one, `dataUrl` is a string starting with `data:`, and `sha256(dataUrl)` equals the hash. If there is no valid copy, the hash is not retried for 10 minutes. An offline or other error pauses the background download until the next successful pull.
- If a blob's JSON size would exceed the batch size limit (9.2), every op that references it is rejected (`blob_too_large`).

> Reference implementation: `src/sync/blobs.js` (`toWireOp`, `toWireOps`, `sha256Hex`, `makeBlobFile`, `verifyBlobFile`, `opRefs`), `src/sync/engine.js` (`ensureBlobs`, `fetchReceipt`, `prefetchReceipts`), `src/lib/receipts.js`. Vectors: `wire.json`, `batches.json` (`batch-wire-form-and-blob-first`, `batch-blob-too-large`).

---

## 8. Drive file layout and file formats

### 8.1 Names
| Name | Pattern a reader MUST use | Content |
|---|---|---|
| `ops-<deviceId>-<seq>.json` | `^ops-(.+)-(\d+)\.json$`, seq an integer ≥ 1 | a batch (8.2) |
| `snapshot-<n>.json` | `^snapshot-(\d+)\.json$`, n an integer ≥ 1 | a snapshot (8.3) |
| `device-<deviceId>.json` | `^device-(.+)\.json$` | a device file (8.4) |
| `blob-<sha256>.json` | any name starting with `blob-` is a blob, never an op file; the hash is taken only from `^blob-([0-9a-f]{64})\.json$` | a receipt blob (7.3) |

- Writers MUST write `seq` and `n` in plain decimal without leading zeros. A reader parses the digits as a number, so `ops-x-007.json` reads as seq 7.
- Every other name MUST be ignored.
- A listing is classified as follows: batches are sorted by (deviceId as a string, seq as a number); snapshots by n descending, then `modifiedTime` descending, then file id ascending. The first snapshot is "the newest". Several snapshots may share the newest n, if two devices compacted at the same time.

### 8.2 Batch: `ops-<deviceId>-<seq>.json`
```json
{ "v": 1, "deviceId": "<writer>", "seq": 12, "createdAt": "2025-11-19T11:00:00.000Z", "ops": [ <op>, ... ] }
```
- `seq` is per device, ≥ 1, strictly increasing and never reused. Gaps are allowed (a reserved seq whose push failed).
- Batches are **immutable**: created once, never updated.
- Ops are in the writer's outbox order and in wire form.
- A reader MUST skip a batch that is not `{ v: 1, ops: [...] }`. It still counts as read, so it is not fetched again.

### 8.3 Snapshot: `snapshot-<n>.json`
```json
{ "v": 1, "n": 4, "createdBy": "<deviceId>", "createdAt": "…",
  "covers": { "<deviceId>": <last seq included>, ... },
  "ops": [ <put per synced doc>, ..., <delete per tombstone>, ... ] }
```
- `ops`: one put per synced doc that has an `_hlc` (collections in the order clients, entries, expenses, invoices, ids in ascending order, then `settings/main`), with `hlc = doc._hlc` and `data` = the doc in wire form. Then one delete per tombstone. Every op has `deviceId` = creator and `opId = "s<n>-<creator>-<i>"`.
- `covers[d] = s` means every batch of device d with seq ≤ s is reflected in the snapshot. A reader MUST reject a snapshot unless `v === 1`, `ops` is an array, and `covers` is an object (not an array) whose values are all integers ≥ 0.

### 8.4 Device file: `device-<deviceId>.json`
```json
{ "v": 1, "deviceId": "…", "name": "Work laptop", "platform": "web|desktop|android|ios",
  "lastSeenHlc": "<clock peek>", "lastAppliedSeq": { "<deviceId>": <seq>, ... },
  "pendingOps": 0, "updated": "<ISO time>" }
```
Written after a successful full sync, at most every 5 minutes, and also right after connect or a device rename. It is updated in place by file id. If that id is gone, the client looks the file up by name, and creates it if it is missing. `lastAppliedSeq` is the device's `maxRead` (10.1). The device file is used for tombstone pruning (11.4) and for the device list in the UI.

### 8.5 Size limit
Every batch file MUST be at most **8 MiB = 8388608 bytes** of JSON size, which keeps it under the desktop proxy's 10 MB body cap. A snapshot larger than that is not written (11.2).

> Reference implementation: `src/sync/layout.js` (`batchName`, `snapshotName`, `deviceFileName`, `blobName`, `parseFileName`, `parseBlobName`, `classifyFiles`, `isBatch`, `isSnapshot`), `src/sync/engine.js` (`writeDeviceFile`, `buildSnapshot`). Vectors: `layout.json`.

---

## 9. Push

### 9.1 Algorithm
A push is at-least-once. Repeat until the outbox is empty:

1. `raw` = the oldest ops in the outbox, at most 5000. Convert them to wire form (7.1).
2. Plan batches (9.2). Remove the rejected ops from the outbox, record them (keep the last 100), and report them when the cycle ends (9.3).
3. Make sure every blob referenced by the kept ops exists on Drive (7.3).
4. For each planned batch, in order:
   1. `seq = nextSeq`; set `nextSeq = seq + 1` and **persist it before** creating the file, so a seq is never reused, even after a crash.
   2. Create `ops-<me>-<seq>.json` with `{ v: 1, deviceId: me, seq, createdAt: now, ops }`.
   3. Record the file as read (own batch, `maxRead[me] = seq`).
   4. Remove exactly these ops from the outbox, by opId.

If the client crashes or fails after step 4.ii but before 4.iv, the same ops are pushed again in a later batch with a new seq. Readers apply them twice, which is harmless (6.2 is idempotent). Ops are removed from the outbox only after their batch exists, so a failure never loses them.

### 9.2 Batch planning (size limit)
With `limit` = 8388608:
- `envelope` = the JSON size of `{"v":1,"deviceId":"<me>","seq":9007199254740991,"createdAt":"<now ISO>","ops":[]}`, which is 108 bytes for a 16-character deviceId.
- The cost of op *i* is the JSON size of its wire form + 1 (the separating comma).
- Go through the ops in outbox order:
  - If `envelope + cost > limit`, or the op references a blob whose JSON size is greater than `limit`: **reject** the op, with reason `op_too_large` or `blob_too_large` (the latter if the blob is the cause).
  - Otherwise, if there is no current batch or `current + cost > limit`: start a new batch with `current = envelope`.
  - Add the op: `current += cost`. A batch may be exactly `limit`.

A rejected op can never be written. It is NOT left to block the queue: the local doc keeps the change, but other devices do not get it.

### 9.3 Reporting
If any op was rejected in a cycle, the cycle ends with status `error` and `lastError = { code: "op_too_large", message, ops: [{ opId, collection, id, hlc, bytes, reason, at }] }`. Unlike `auth`, this error does not stop polling.

### 9.4 When to push
Local writes trigger a push after a debounce of 1.5 s, and at most 5 s after the first pending write. Every full sync cycle (pull, then push) also pushes. No push is scheduled while the status is `offline`, `backoff` or a stopping error.

### 9.5 One sync engine per local store
A client MUST serialise sync cycles per local store. At most one cycle (pull, push with its `nextSeq` reservation, maintenance and compaction, or a forced compaction) may run at a time for one local store, even when several instances of the app open the same store, for example several browser tabs of the web app sharing one IndexedDB. Otherwise two instances read the same `nextSeq`, two different batches get the same `(deviceId, seq)`, and a snapshot's `covers` can claim a batch whose ops it does not contain, so cleanup (11.3) deletes ops that exist nowhere else.

1. Every cycle holds an exclusive lock named `billable-sync` for its whole duration.
2. Inside the lock, before anything else, the cycle re-reads the engine state (10.1) **from persistent storage**, never from a copy cached by this instance. Every save of the engine state carries `writer = { owner, n }`: a random id of the engine instance and its save count. If the persisted `writer` differs from the one in this instance's copy, another instance has run since. The client MUST then reload all its local data from storage (docs, tombstones, outbox, and the clock per 4.4 with its previous value carried) and take the engine state from storage. `nextSeq`, the page token and the read cursors are then current, and they describe data this instance actually holds.
3. Outbox ops of this instance that are no longer in storage after the reload (another instance pushed and acknowledged them, or stored its own op under the same outbox id) are written again under a new outbox id if the stored doc (or its tombstone) still carries the op's `hlc`. Pushing an op twice is harmless (9.1); losing it is not. Ops whose doc has changed since (a later write has its own op) or was wiped (12.2) are dropped.

A client that runs only one instance per store (desktop with one renderer, mobile) meets rule 1 without a lock.

**Web reference.** The engine takes the lock as an injectable `lock(name, fn)`; the default runs `fn` directly. The web runtime passes `navigator.locks.request('billable-sync', { mode: 'exclusive' }, fn)` (Web Locks API). Where that API is missing, it falls back to a lease in `localStorage`: key `billable-sync-lease:billable-sync` = `{ tab, until }`, valid 30 s, renewed every 10 s while held, removed when done, polled every 0.5 s while another tab holds it. The lease is best effort, because `localStorage` has no compare-and-set and a throttled background tab can miss a renewal. If neither is usable, cycles are not serialised (the behaviour before this rule).

> Reference implementation: `src/sync/engine.js` (`push`, `planBatches`, `onOutboxChange`, `refreshState`, `SYNC_LOCK_NAME`, headers "PUSH", "BATCH SIZE" and "ONE ENGINE PER STORE"), `src/sync/syncStore.js` (`readPersisted`, `reloadFromDisk`), `src/lib/store/localStore.js` (`readPersisted`, `reloadAll`), `src/sync/tabLock.js`, `src/sync/runtime.js`. Vectors: `batches.json`. Tests: `tests/integration/sync8-tab-lock.test.js`.

---

## 10. Pull

### 10.1 Local engine state (`local/syncEngine`, never synced)
| Field | Meaning |
|---|---|
| `nextSeq` | The next seq for this device's batches (starts at 1). |
| `pageToken` | The saved `changes.list` token (null = do a full pull). |
| `initialized` | True after the first full pull of this connection. |
| `read` | `{ fileId: name }` of batch files known to be applied (including own). |
| `maxRead` | `{ deviceId: highest seq applied }`. Own = last seq written. Raised to a snapshot's covers when the snapshot is applied. |
| `snapshotN`, `snapshotId`, `snapshotCovers` | The newest snapshot known. |
| `others`, `gone` | Ids of snapshot/device/blob files seen, and recently removed ids (the last 1000). |
| `replacePending`, `pruneCandidate`, `rejectedOps`, `deviceFileId`, timestamps | See sections 9, 11 and 12. |
| `writer` | `{ owner, n }`: the engine instance that saved this state, and its save count (9.5). |

### 10.2 Which pull
A pull is **full** if the connection is not initialised or there is no token, and **incremental** otherwise. If a Replace is pending (12.2), the pull is the Replace.

### 10.3 Full pull
1. `token = getStartPageToken()`, taken **before** listing, so nothing created during the listing is missed. Then list all files and classify them (8.1).
2. Let S be the newest snapshot. If S exists and (forced, or not initialised, or `S.n > snapshotN`), read S. If it is not a valid snapshot, fail with a retryable error. **Apply** S if it is forced, or not initialised, or if `S.covers[d] > maxRead[d]` for any d. Applying means applying every op through 6.2, then `maxRead[d] = max(maxRead[d], covers[d])`. Remember S as the newest known snapshot either way.
3. For every listed batch (own batches included, since after a Replace or lost state they are needed) that is not in `read`: if S was applied and `seq <= S.covers[deviceId]`, skip it but mark it read. Otherwise read it and apply its ops in order. Batches are processed in classification order.
4. Mark the batches read and raise `maxRead`. Drop `read` entries whose file is no longer listed. Remember snapshot, device and blob ids in `others`. Set `nextSeq = max(nextSeq, highest own listed seq + 1)`. Save the token and set `initialized = true`.
5. **Missing-file recovery:** a batch that is gone when read (`not_found`) means compaction ran elsewhere, and its ops are in the newest snapshot. Retry the whole full pull with the snapshot forced, up to 3 attempts in total. After the 3rd attempt, continue anyway.

### 10.4 Incremental pull
1. Call `listChanges(token)` and follow `nextPageToken` until a page has `newStartPageToken`. If a page has neither, keep the current token. A rejected token (`invalid_token`) clears the token and runs a full pull instead.
2. For each change:
   - Removed (or trashed): collect the file id as removed.
   - Not removed, a batch name: if it is already in `read`, ignore it. If it is an own batch, mark it read without reading it. Otherwise collect it, keyed by file id: the same change may arrive twice and in any order.
   - Snapshot, device or blob names: remember them in `others`.
   - Anything else: ignore.
3. For each removed id: if it was collected in this pull, it was removed before it could be read, so a full pull is needed. If it is a file this device never saw (not in `read`, `others`, `gone`, nor the known snapshot id), it may have been an unread batch, so a full pull is needed. Otherwise forget it.
4. Read and apply the collected batches, sorted by (deviceId, seq). A batch that is `not_found` when read means a full pull is needed. Mark each applied batch read.
5. If a full pull is needed, run a full pull with the snapshot forced (10.3). It is safe because only batches covered by the newest snapshot are ever deleted.
6. Only then save the new token. An error in between leaves the old token, so the next pull re-reads the same changes. That is safe because applying is idempotent.

Every op from Drive goes through 6.2. Ops for local-only paths are ignored there.

### 10.5 Forced pull
Before generating an invoice, a client MUST run a pull, which reduces duplicate invoice numbers (section 14) and stale invoice lines.
- If the pull changed the data of the invoice period, show the refreshed preview instead of generating.
- If the pull fails (for example offline), generate from local data and tell the user so.

> Reference implementation: `src/sync/engine.js` (`fetchFull`, `fetchFullRetrying`, `applyPlan`, `pullFull`, `pullIncremental`, `forcePull`, header "PULL").

---

## 11. Compaction, cleanup and tombstone pruning

Maintenance runs after a successful full sync cycle (pull and push).

### 11.1 When to compact
At most every 10 minutes: if more than 200 known batches are not covered by the newest known snapshot, or any known batch is covered (so there is something to clean up), run compaction:
1. List all files. Read the newest snapshot (8.1) unless it is the one already known. If it cannot be read or is invalid, stop.
2. `uncovered` = listed batches with `seq > snapshotCovers[deviceId]`. If `uncovered > 200` (or compaction is forced), write a snapshot (11.2), then list again.
3. Clean up (11.3).

### 11.2 Writing a snapshot
1. Read and apply every listed batch that is not in `read` (6.2) and mark it read. If one is `not_found`, stop (try again next time).
2. Build the snapshot from **local state** (8.3) with `n` = the newest listed n + 1 and `covers = maxRead`. Convert the ops to wire form and ensure their blobs exist (7.3).
3. If its JSON size is over 8388608, do not write it (log it). Batches stay readable.
4. Create `snapshot-<n>.json`, then read it back. If it does not read back as a valid snapshot with the same `n` and the same number of ops, delete it and stop.
5. Remember it as the newest known snapshot.

### 11.3 Cleanup and grace periods
1. Read **every** snapshot that has the newest n. If any of them is not a valid snapshot, delete nothing. Ignore ones that are already gone. If none can be read, delete nothing.
2. Delete every snapshot with a smaller n.
3. `covered = componentwise minimum of their covers` (a device missing from one map counts as 0). Delete a batch only if `seq <= covered[deviceId]` **and** its `modifiedTime` is older than **7 days**. The grace period lets slow devices still read it incrementally; a device later than that loads the snapshot instead.
4. **Blob garbage collection:** delete a `blob-<sha>.json` only if no expense or invoice op in the newest snapshot(s) references it, no local expense or invoice references it (by `receiptRef`, by `receipts[].ref`, or by inline bytes whose hash it is), and its `modifiedTime` is older than 7 days.

A delete that returns `not_found` counts as done.

### 11.4 Tombstone pruning (local only)
Tombstones would otherwise grow forever. Pruning is local and never changes synced docs:
1. When the outbox is empty and there is no candidate: capture a candidate = the tombstones whose hlc wall is older than **30 days**, plus `V = maxRead` at that moment.
2. When the device file is written (11.5) and a candidate exists: list the device files. Ignore this device, and devices whose `updated` is older than **90 days** (they are treated as gone). Prune the candidate, removing each tombstone only if its stored hlc still equals the captured one, once **every** remaining device D has `pendingOps === 0` and `lastAppliedSeq ≥ V` componentwise, **and** this device has applied D's batches up to D's own reported seq (`maxRead[D] ≥ D.lastAppliedSeq[D]`).

Why this is safe: every device has applied those deletes and had no unpushed op older than them, and every op pushed before that moment has already been applied here while the tombstone still existed. The limit is in 17.3.

### 11.5 Device file cadence
The device file (8.4) is written at most every 5 minutes, after a successful full cycle, and immediately after connect or a rename.

> Reference implementation: `src/sync/engine.js` (`maintenance`, `compact`, `learnNewestSnapshot`, `writeSnapshot`, `buildSnapshot`, `cleanup`, `collectBlobGarbage`, `maybePruneTombstones`, `writeDeviceFile`), `src/sync/layout.js` (`minCovers`, `vectorCovers`). Vectors: `layout.json` (`covers-vectors`, `classify-files-order`).

---

## 12. Connect and disconnect

### 12.1 First sign-in: Merge
If the device holds no synced data, a client connects with Merge silently. If it does (any client, entry, expense or invoice, or saved `settings/main`), the user MUST choose between **Merge with Drive** and **Replace this device's data with the Drive copy**.

Merge:
1. Enable sync (create the device identity if needed).
2. **Bootstrap the outbox** in one transaction. For every synced doc, in the order clients, entries, expenses, invoices (ids ascending), then `settings/main`: a doc without a valid `_hlc` gets `tick()` and `schemaVersion` (and is stored that way), while a doc with one keeps it. Append a put op with the stored doc. Then append a delete op for every tombstone (with its hlc). Every op has `deviceId = this device`.
3. Reset the read cursors (`pageToken`, `initialized`, `read`, `maxRead`, snapshot fields, `others`, `gone`) and the prune candidate.
4. Run a full sync: full pull, push, then the device file. LWW merges both sides.

### 12.2 First sign-in: Replace
1. Persist `replacePending = true`, so an interrupted Replace is retried by the loop.
2. Enable sync, then download everything a full pull needs with **fresh** cursors and the snapshot forced (10.3), **without applying it**.
3. Only after the download has succeeded: wipe this device's synced data, meaning every synced doc, every tombstone and every outbox op, in one transaction and without creating ops or tombstones. `state/timer`, `local/*` and the blob cache are kept. If the download fails, nothing is wiped.
4. Reset the cursors, apply the downloaded snapshot and batches (10.3 steps 2–4), and clear `replacePending`.

### 12.3 Disconnect (sign out)
Disable sync and reset the read cursors and the prune candidate. **All data is kept**, including the outbox and tombstones. Sign out of the account. Reconnecting later goes through 12.1 again.

> Reference implementation: `src/sync/engine.js` (`connect`, `prepareMerge`, `replaceFromDrive`, `doDisconnect`), `src/sync/syncStore.js` (`enableSync`, `bootstrapOutbox`, `wipeSyncedData`, `disableSync`), `src/ui/syncModel.js` (`firstSyncAction`, `hasLocalSyncedData`). Vectors: `merge.json` (`bootstrap-outbox`, `sync-disabled-local-writes`).

---

## 13. Errors, backoff and polling

### 13.1 Transport error codes
| Code | Cause | Engine status | Retry |
|---|---|---|---|
| `auth` | 401 after one refresh, or no or revoked credentials | `error` | **None**: polling stops until the user signs in again or presses Sync now |
| `offline` | no network (no HTTP response) | `offline` | backoff |
| `rate_limit` | 429, or 403 with reason `userRateLimitExceeded`, `rateLimitExceeded`, `quotaExceeded` or `dailyLimitExceeded` | `backoff` | backoff |
| `server` | 5xx | `backoff` | backoff |
| `forbidden` | any other 403 | `backoff` | backoff |
| `not_found` | 404 on a file | handled in place (10.3, 10.4, 11) | n/a |
| `invalid_token` | `changes.list` rejected the token (400, 404 or 410) | full pull | n/a |
| anything else (`bad_content`, `corrupt`, `http_<status>`, …) | | `backoff` | backoff |

### 13.2 Backoff
For consecutive failure number k ≥ 1 (reset after a success): `cap = min(300000, 5000 · 2^(k−1))` ms and `delay = round(cap/2 + cap/2 · r)`, with r uniform in [0, 1).

### 13.3 Polling cadence
- While the app is visible, run a full sync cycle every **5 s**. While it is hidden, every **60 s**. When it becomes visible again, sync immediately.
- When the network state changes (`online`/`offline` events), and when the user presses "Sync now", sync immediately.
- Local writes push after the debounce in 9.4.
- Nothing runs unless sync is enabled on this device and the account is signed in.

> Reference implementation: `src/sync/transport.js` (`classifyError`, `DRIVE_ERROR_CODES`), `src/sync/driveRest.js` (status mapping), `src/sync/layout.js` (`backoffDelay`), `src/sync/engine.js` (`DEFAULT_INTERVALS`, `schedule`, `setVisibility`), `src/sync/runtime.js`. Vectors: `layout.json` (`backoff-delay`).

---

## 14. Duplicate invoice numbers

Two offline devices can issue the same invoice number. The protocol keeps **both** invoices: they are different docs, and LWW never merges them. Clients MUST NOT renumber automatically.

**Detection.** Group the invoices by number. A number is usable unless it is absent, null, or a string that is empty after trimming. Numbers compare by value: `7`, `"7"` and `" 7 "` are the same. A group is any number used by two or more invoices. Invoices within a group are sorted by `generatedAt` ascending (missing = `""`), then by id. Groups are sorted numerically when both numbers are numeric, otherwise by string. A group's number is reported as a number when the trimmed key is a canonical number, otherwise as the string.

**Renumber (user action).** The UI warns about each group and offers to renumber the **newest** invoice of the group (the last one in group order). Renumbering MUST first do a forced pull. It then sets the invoice's `number` to the next free number, `max(floor(settings.nextInvoiceNumber) or 1, highest used number + 1)`, and records `renumberedFrom` (the old number) and `renumberedAt` (ISO time). Finally it sets `settings.nextInvoiceNumber = number + 1`. Both are ordinary synced writes.

> Reference implementation: `src/sync/duplicates.js` (`groupDuplicateInvoiceNumbers`), `src/ui/syncModel.js` (`duplicateMarks`, `nextFreeInvoiceNumber`), `src/ui/sync.js` (`renumberInvoice`). Vectors: `duplicates.json`.

---

## 15. Security

- Scopes are limited to `drive.appdata openid email` (2.2). A client MUST NOT ask for broader Drive scopes.
- **Desktop:** sign-in (loopback redirect + PKCE), the refresh token (encrypted with the OS keystore via Electron `safeStorage`) and all Drive HTTP stay in the main process. The renderer never sees a token. It sends request descriptors over the IPC channel `billable:sync:driveRequest` to a proxy that validates them strictly: only the calls in 2.3, only `spaces=appDataFolder`, file ids matching `^[A-Za-z0-9_-]{1,256}$`, JSON or multipart bodies up to 10 MB. The proxy adds the bearer token and returns only `{ status, body }`. The renderer's CSP stays `connect-src 'self'`.
- **Web:** a short-lived (1 hour) Google Identity Services access token, kept in memory only. After a reload the user signs in again; there is never a popup without a click.
- **Android** (planned): Credential Manager plus AuthorizationClient. Following Google's guidance, do not store refresh tokens on the device; re-authorize silently each session.
- Tokens MUST NOT be written to logs, ops, device files or local docs.
- Data at rest on Drive is protected by the user's Google account. The protocol adds no encryption of its own (non-goal).
- Clients MUST treat everything read from Drive as untrusted input: validate ops (5.2), envelopes (8.2, 8.3) and blobs (7.3), and ignore local-only paths (3.1).

> Reference implementation: `electron/googleAuth.js`, `electron/driveProxy.js`, `electron/syncIpc.js`, `electron/preload.cjs`, `src/sync/desktopBridge.js`, `src/sync/googleWebAuth.js`.

---

## 16. Versioning

- Every protocol object carries `v`: ops, batches, snapshots, device files and blob files. Version 1 clients MUST write `v: 1`.
- A v1 client MUST ignore an op with `v !== 1` (5.2), and MUST skip a batch with `v !== 1` (8.2). A skipped batch is marked read and is not re-read.
- A v1 client rejects a snapshot whose `v !== 1`. In a full pull that is a retryable error, so a foreign-version file named `snapshot-<n>.json` would stall every v1 client. Therefore:
  - **Compatible changes** (new optional fields in docs, new optional fields in files) do NOT change `v`. Readers ignore unknown file fields and preserve unknown doc fields. Record shape changes use `schemaVersion` (3.2).
  - **Incompatible changes** (new op kinds, a different merge rule, a different clock) define protocol v2. A v2 client MUST write its files under **new name prefixes** that v1 ignores (for example `ops2-…`, `snapshot2-…`). It MUST NOT write `ops-*`, `snapshot-*` or `blob-*` files with `v !== 1`. While any device file shows a v1 client that has been active within 90 days, a v2 client MUST keep writing v1-compatible files as well (dual-write), so both generations converge. `device-<id>.json` gains a protocol field in v2 so clients can tell the generations apart.
- `schemaVersion` and the protocol `v` are independent.
- The local-write clock rule (6.1) and one engine per store (9.5) change only what a client does locally. They change no file, no op and not the merge rule, so they are part of v1. A client that predates them interoperates with one that follows them; it only keeps the defects they fix.

> Reference implementation: `src/sync/layout.js` (`PROTOCOL_VERSION`, `isBatch`, `isSnapshot`), `src/sync/syncStore.js` (`isValidOp`). Vectors: `merge.json` (`malformed-remote-ops-ignored`), `layout.json` (`envelope-shape-checks`).

---

## 17. Open issues

These are known limits or disagreements in the reference implementation. A port MUST behave like the reference (the vectors pin it) until the issue is resolved and this document is updated.

1. **Future clip versus local writes: resolved.** A local edit of a doc whose clock was more than 24 h in the future used to get a lower clock than that doc, so it lost everywhere. This is now normative: the local-write clock rule (6.1 step 2) and the restart rule (4.4 step 2). Vectors: `merge.json` `future-clip-*`. The former `future-clip-local-write-known-issue` is now `future-clip-local-write-beats-current`.
2. **One writer per device: resolved.** Two browser tabs used to be able to reserve the same batch `seq`. This is now normative: "a client MUST serialise sync cycles per local store" (9.5). Two limits remain for several tabs of one store. Between sync cycles each tab works on its own in-memory copy, so a tab sees another tab's local edits only after its next cycle reloads, or after a page reload. And both tabs share one deviceId with separate clock instances, so two edits of the same doc made in two tabs in the same millisecond could get equal clock strings (6.2 then keeps whichever a device saw first). Both would need a store shared across tabs.
3. **Tombstone pruning and long-silent devices** (11.4). A device silent for more than 90 days that comes back with old unpushed ops can revive a doc whose tombstone was pruned everywhere.
4. **Wall overflow.** At the 13-digit maximum (year 2286), a counter overflow would produce a 14-digit wall and break string ordering. This is not handled.

---

## 18. Conformance vectors

[`vectors/`](vectors/) holds platform-neutral JSON test vectors, described in [`README.md`](README.md):

| File | Covers |
|---|---|
| `hlc.json` | Section 4: encode, parse, compare, tick, receive, overflow, future clip, malformed input |
| `merge.json` | Sections 3, 4.4, 5, 6, 12: capture, the local-write clock rule (future clip and successor), LWW, ties, idempotency, tombstones, local-only paths, settings, disabled sync, bootstrap, clock initialisation |
| `wire.json` | Section 7: SHA-256 of data URLs, wire substitution for expenses and invoices, blob file format and verification |
| `layout.json` | Sections 8, 11, 13: file names, classification order, covers, backoff, envelope checks |
| `batches.json` | Sections 7, 9: batch splitting under a byte limit, `op_too_large`, `blob_too_large`, wire form in batches |
| `duplicates.json` | Section 14: duplicate invoice number grouping |

A client conforms to protocol v1 when its runner passes every vector in these files. The JavaScript reference runs them in `tests/integration/sync8-conformance.test.js`.
