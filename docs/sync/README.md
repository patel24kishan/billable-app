# Drive sync documentation

| Document | For whom | What it covers |
|---|---|---|
| [google-cloud-setup.md](google-cloud-setup.md) | Whoever owns the Google account | One-time setup in the Google Cloud console: project, Drive API, consent screen, OAuth client IDs. |
| [protocol-v1.md](protocol-v1.md) | Anyone writing a sync client (Kotlin, Swift, or a JavaScript change) | The sync protocol v1 specification: record model, clock, ops, merge rule, receipts, Drive files, push and pull, compaction, connect, errors, versioning, open issues. |
| [vectors/](vectors/) | Client implementers and CI | Platform-neutral conformance vectors. Every client must pass all of them (format below). |
| [../architecture/data-model.md](../architecture/data-model.md) | Everyone | Per-collection fields of the records that sync. |

The JavaScript reference implementation lives in `src/sync/`. Its conformance runner is `tests/integration/sync8-conformance.test.js` (`npx vitest run tests/integration/sync8-conformance.test.js`).

## Conformance vectors

Each file in `vectors/` is one **suite**:

```json
{ "suite": "merge", "protocol": 1, "description": "…", "vectors": [ { "name": "…", "description": "…", "initial": …, "steps": [ … ], "expect": { … } } ] }
```

- `name` is unique across all files. Report failures by name.
- Steps run in order. A step's `expect` is checked right after the step runs; the vector's `expect` is checked after the last step.
- `at` on a step (milliseconds since the epoch, possibly fractional) sets the device's physical clock **before** the step runs. It stays set until the next `at`.
- Compare JSON values by deep equality: object key order does not matter, array order does. `null` in `expect.docs`/`localDocs` means the doc does not exist.
- Wherever an expected op has `"opId": "*"`, accept any non-empty string as the opId.

### `hlc.json`
`initial` is `null` for pure-function vectors. Otherwise it is `{ deviceId, last? }`: create one clock with that deviceId, seeded with `last` (section 4.3). The clock reads the physical time set by `at`.

| step `do` | Run | Check |
|---|---|---|
| `encode` | `encode(wall, counter, deviceId)` | equals `expect` |
| `parse` | `parse(input)` | equals `expect` (`{ wall, counter, deviceId }` or `null`) |
| `compare` | `compare(a, b)` | equals `expect` (-1, 0, 1). `null` means a missing value. |
| `tick` / `receive` (`remote`) / `peek` | on the clock | equals `expect` |
| `create` | create a clock with `deviceId` | throws if and only if `expectError` |

### `merge.json` and `batches.json` (one device with a local store)
`initial` is the device's **persisted state at start**. The clock is not created yet; it is initialised lazily per section 4.4 at the time of the first step that needs it.

```json
{ "deviceId": "aaaaaaaaaaaaaaaa", "syncEnabled": true,
  "docs":      { "clients/c1": { …, "_hlc": "…", "schemaVersion": 1 } },   // synced docs
  "localDocs": { "state/timer": { … } },                                    // local-only docs (optional)
  "tombstones": [ { "collection": "clients", "id": "c9", "hlc": "…" } ] }
```

| step `do` | Run | Check |
|---|---|---|
| `localSet` | The app stores `data` as the complete document at `path` (a local write, section 6.1 or 6.3). `data` always includes `updatedAt`; store it unchanged. Do not re-stamp it. | |
| `localDelete` | The app deletes the document at `path`. | |
| `applyRemote` | Apply `op` as a remote op (section 6.2). | the result (changed or not) equals `expect` |
| `bootstrap` | Bootstrap the outbox (section 12.1). | the number of ops added equals `expect` |
| `checkDoc` | Read the doc at `path`. | equals `expect` (`null` = absent) |
| `checkClock` | `peek()` the clock. | equals `expect` |
| `push` | (`batches.json`) Run one full sync cycle against an **empty** in-memory Drive with batch limit `maxBatchBytes`. Device-file writing and compaction are off. | see below |

Final `expect` (each key optional):

| Key | Meaning |
|---|---|
| `docs` | The **complete** set of synced docs, `path → doc`. |
| `docsInclude` | Only these paths, `path → doc`. |
| `localDocs` | These local-only paths, `path → doc` or `null`. |
| `tombstones` | All tombstones, sorted by `hlc` ascending. |
| `outbox` | All outbox ops, in order. |
| `clock` | `peek()` of the clock. If no clock exists yet, initialise it now (section 4.4). |
| `batches` | (`push`) The batch files created, sorted by seq: `{ seq, paths: ["collection/id", …], ops? }`. With `ops`, compare the wire ops exactly. |
| `rejected` | (`push`) The ops rejected as too large, in order: `{ path, reason, bytes? }`. |
| `blobFiles` | (`push`) Every `blob-*` file created: `{ name, content, createdBeforeBatch? }`. `createdBeforeBatch: s` means the blob was created before batch seq `s`. |
| `envelopeBytes`, `opBytes` | (`push`) Byte accounting (section 9.2): the envelope size, and `path → wire op JSON size + 1`. |
| `status` | (`push`) The cycle's result: `{ state, code? }` (`code` = `lastError.code`). |

Batch sizes depend on the exact JSON size of the wire ops. The vectors use only ASCII strings without characters that need escaping, so any compact JSON serializer gives the same size whatever its key order.

### `wire.json`
| step `do` | Run | Check |
|---|---|---|
| `sha256` | The hex SHA-256 of the UTF-8 bytes of `input` | equals `expect` |
| `toWireOp` | The wire form of `input` (section 7.1) | `expect.op`, plus the blob files to upload, `expect.blobs`, in order. The input must not be modified. |
| `opRefs` | The blob refs of the wire op `input` | equals `expect` (in order) |
| `makeBlobFile` | The blob file for `sha256`, `type`, `dataUrl` | equals `expect` |
| `verifyBlobFile` | Verify `file` as the blob for `sha256` (section 7.3) | equals `expect` |

### `layout.json`
`batchName`, `snapshotName`, `deviceFileName`, `blobName`, `parseFileName`, `parseBlobName`, `classifyFiles` (the expected lists hold file ids), `minCovers`, `vectorCovers`, `backoffDelay` (with the random draw fixed to `random`), `isBatch`, `isSnapshot`. Each step is a function call compared to `expect`, as defined in sections 8, 11 and 13.

### `duplicates.json`
`groupDuplicateInvoiceNumbers(input)` (section 14). Each group is compared as `{ number, ids }`, where `ids` lists the group's invoice ids in group order.

## Running the vectors from a native client

1. Copy `docs/sync/vectors/*.json` into the client's test resources unchanged, and keep them in sync with this repository. Never edit them per platform.
2. Write one small runner per suite (as `sync8-conformance.test.js` does): parse each file, run each vector in a **fresh** in-memory store, give the clock the step's `at` time, and assert the expectations exactly. For `batches.json`, use the client's real push path against an in-memory Drive fake.
3. Generate one test case per vector name, so failures name the vector.
4. A client conforms to protocol v1 only when every vector passes. A vector that a client cannot pass is a protocol question: raise it against `protocol-v1.md`, and do not skip the vector.
5. New behaviour gets a new vector here first. The JavaScript reference must pass it before any port relies on it.
