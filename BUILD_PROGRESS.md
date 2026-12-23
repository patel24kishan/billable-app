# Build progress: Phase 7 (Google Drive sync)

Log only. The blueprint is `plan.md` → "Phase 7: Google Drive sync". Branch: `feature/drive-sync`.

## Baseline
- Commit `bfd1792`, which only adds docs and the plan on top of the last gated code commit `869e3ff` (Step 17).
- `npm test`: 39 files, 321 tests, all passing. This is the last full-gate result at `869e3ff`, repeated 10 times then. Commits since are docs-only.
- `npm run build`: passes.
- No pre-existing failures.

## Feature order and status

| # | Feature (plan.md Phase 7 step) | Status | Model | Notes |
|---|---|---|---|---|
| 0 | Branch + setup guide | done (bfd1792) | main | `docs/sync/google-cloud-setup.md`; `sync.config.local.json` git-ignored |
| 1 | Spike (go/no-go): shared appDataFolder, `changes.list`, latency | **done (GO)** | — | 2026-12-06 real account: desktop (Electron, isolated profile) + web (Chrome, localhost:5173) share the appDataFolder; edits sync both ways in ~5 s. No fallback needed. |
| 2 | Sync-ready data layer (HLC, device id, tombstones, outbox, `applyRemote`) | unit + integration tested, committed fbb31d7 | opus | 42 files / 371 tests (321 old untouched + 50 new); suite run by main 2x + implementer 6x; build ok |
| 3 | Sync engine (pure): ops/batches, LWW+tombstones, pull/push, compaction, duplicate invoice numbers | unit + integration tested, 2b808a2 + int tests | opus | 47 files / 431 tests; main ran suite 2x after unit, 2x after integration |
| 4 | Drive transport (REST) + web GIS auth | unit + integration tested | sonnet | 50 files / 474; integration = REST contract test running the real engine (F3) on the real store (F2) through REST transports over a fake HTTP Drive |
| 5 | Desktop auth + IPC (loopback PKCE, safeStorage, `driveProxy`) + smoke with fake Drive | unit + integration tested | opus | 54 files / 586; smoke OK with new sync checks; integration = sync5-desktop-bridge (renderer bridge + REST transport + engine + store over an in-process proxy) + smoke end-to-end against a fake Drive HTTP server |
| 6 | Receipts as Drive blobs | unit + integration tested | opus | 58 files / 627; smoke OK; one review round (invoice receipts as refs, size-aware batches, op_too_large) |
| 7 | UI: Sync card, status dot, first-sync dialog, pull-before-generate, duplicate warning | unit + integration tested | opus | 60 files / 654; smoke OK; integration = 14 app-level tests over the real IPC handlers + proxy + fake HTTP Drive + second device |
| 8 | Protocol spec + conformance vectors | done, 41e633e | opus | 61 files / 728; 73 vectors run against the real modules |
| 9 | End-to-end with the user's account + installer rebuild | done | main | 2026-12-06 manual E2E: 4 of 4 passed. 2026-12-23 installer rebuilt; 63 files / 759, 10x; dev and packaged smoke OK |

## Reorder note
Feature 1 (spike) needs credentials that only the user can create, so features 2–4 go first. They are platform-neutral and tested against a fake Drive. If the spike fails (appDataFolder not shared across client IDs), only the folder/scope choice in the transport changes (fallback in plan.md: a visible folder with `drive.file`). The engine is unaffected.

## Log
- Feature 2 dispatched (opus, `sync-step2`).
- Feature 2 verified by main: `npx vitest run` 2x → 42 files, 371 passed, no errors; build ok. Diff reviewed: localStore writes go through one atomic `commit()` with an internal write hook (symbol-keyed, not on the public API). With sync off, behaviour is unchanged.
- Assumptions recorded (conservative readings of plan.md):
  - `schemaVersion` and `_hlc` are stamped only while sync is on.
  - A put newer than a delete re-creates the doc.
  - A remote clock more than 24 h in the future is not adopted, but the op is still applied by its full HLC (documented limit).
- Feature 3 dispatched (opus, `sync-step3`). Open points from feature 2 are assigned to it:
  - a Replace-mode wipe primitive;
  - a tombstone pruning threshold based on every device's progress plus a grace period;
  - debounced push from the outbox;
  - batching by time window.
- Feature 3 verified by main: 46 files / 424 passed, run 2x; build ok. Two additive syncStore methods (`removeTombstones`, `wipeSyncedData`). Committed as 2b808a2.
- Integration tests for features 2+3 (opus, `sync-int3`): `tests/integration/sync-int-app.test.js`, 7 scenarios through the real app UI with a second headless device and a shared fake Drive. Main ran 47 files / 431 passed, 2x. No bugs found.
- Open product decision for feature 7 (flag to the user): with Merge, a device's never-synced `settings/main` overwrites the Drive settings. Default: warn about it in the first-sync dialog.
- Feature 4 dispatched.
- Feature 4 verified by main: 50 files / 474 passed, 2x; build ok. The GIS script is referenced only in googleWebAuth.js (lazy). Integration coverage of 2+3+4 comes from sync4-rest-contract.test.js (engine + store + REST over fake HTTP), which I accepted as the cumulative integration test for this feature.
- Feature 5 dispatched (opus).
- Feature 5 verified by main: 54 files / 586 passed, 3x; build ok; `node scripts/smoke.mjs` gives SMOKE OK with sync-signin, sync-proxy-validation, sync-engine and sync-signout checks. Diff reviewed: tokens stay in main, CSP unchanged, proxy is allowlisted.
- Suggestion (not in plan.md, not done): the smoke hook loads whenever a desktop page URL has `?smoke=1`. Harden later by also requiring a flag from main, so a page that navigates itself to `?smoke=1` cannot trigger it. The risk is low, since it would need script execution in the renderer.
- Feature 6 next (receipts as Drive blobs). Proxy allowlist note from F5: only JSON or multipart string bodies up to 10 MB.
- Feature 6: model changed sonnet→opus, because it touches the engine contract and the data model. Main sent it back once: invoice ops embedded receipt bytes, which could exceed the 10 MB proxy cap and block sync. Fixed with invoice receipt refs, size-aware batch splitting (8 MB) and op_too_large handling. Main verified 58 files / 627, 2x; build ok; smoke OK. Plan's "receipt images stored once by content hash" was read as covering all receipt images, invoices included.
- Feature 7 dispatched (opus).
- Feature 7 verified by main: 60 files / 654, 2x; build ok; smoke OK. Accepted additions:
  - Generate refuses to proceed when the forced pull changed the previewed rows, and refreshes the preview instead. This is a conservative reading of "forced pull before Generate".
  - `engine.announceDevice()`, so a device rename propagates promptly.
- Feature 8 dispatched (opus).
- Feature 8 verified by main: 61 files / 728, 2x. The spec review found 2 defects in features 2 and 3, now being fixed (opus, `sync-fix1`):
  - (1) a local write can lose to a remote op stamped more than 24 h in the future → rule: a local write must exceed the doc's current clock;
  - (2) two web tabs can reserve the same batch seq → serialise sync cycles per store with a lock (Web Locks API on the web).
  Two more are documented only in spec section 17: v2 snapshot naming must use new prefixes, and the HLC width overflows in the year 2286.
- Fixes verified by main: 63 files / 759, 3x; build ok; smoke OK. Committed.
  - Accepted two beyond-brief changes as necessary for correctness: a full store reload when another tab has run, and an outbox rescue.
  - Remaining documented limit: two tabs share one deviceId, so equal clock strings within the same millisecond are possible in theory.
  - Suggestion (not done): a per-tab clock suffix.
- Next: feature 1 (spike) and feature 9 (E2E). Both are blocked on the user's Google Cloud client IDs. Features 2–8 are complete.
- User decision (2026-12-05): keep the hidden appDataFolder. Ask the user again about a visible named folder after the real-account test passes. Config templates created (git-ignored): sync.config.local.json and .env.local, both still holding placeholders.
- 2026-12-06 Feature 1 spike PASSED on the user's real Google account. Config files validated (desktop ID + secret, web ID; webClientId key removed from the JSON because the desktop never reads it). Desktop ran via `electron . --user-data-dir=<scratchpad>` so real %APPDATA%\billable stayed untouched (mtime verified). Desktop and web client IDs see the same appDataFolder; `changes.list` with spaces=appDataFolder works; observed latency ~5 s in both directions. Next: ask user about a visible named folder (per their decision), then feature 9 E2E scenarios.
- 2026-12-06 User decision (final): keep the hidden appDataFolder (drive.appdata). The visible-folder fallback is dropped.
- 2026-12-06 Feature 9 manual E2E on the real account: all 4 passed (offline edits, same-record conflict, delete vs edit, duplicate invoice number warning). Remaining for F9: installer rebuild. User next asked for first-run popup + guided tutorial mockups (design only, no code yet).
- 2026-12-07 plan.md: appended Phase 8 (first-run onboarding + guided tour) from the approved canvas designs, by user request. Not started.
- 2026-12-23 Phase 7 resumed at feature 9. The baseline run failed 2 of 759 (`sync-int-app.test.js`, scenarios 3 and 7), every time. Cause: vitest loads `.env.local`, which has held a real web client ID since 2026-12-06, so the booted test app had sync configured. Not a product bug: with the variable blank, 759 pass. Fix: `vitest.config.js` pins `VITE_GOOGLE_WEB_CLIENT_ID` to blank; no test was changed.
- 2026-12-23 Feature 9 installer rebuild verified by main: `npm test` 10x → 63 files / 759 passed; build ok; dev smoke OK; `npm run dist` ok; packaged smoke (`release/win-unpacked/Billable.exe`) OK. The asar holds only `dist/`, `electron/` and `package.json`. `release/Billable-Setup-1.0.0.exe`: 120,820,747 bytes, unsigned, SHA-256 `5d65110521fa2905c81dd48f29f4f162d7f39c4f203dc6c7050c8e922918a094`. The installer itself was not run. Phase 7 is complete.

---

# Build progress: Phase 8 (first-run onboarding and guided tour)

Log only. The blueprint is `plan.md` → "Phase 8". Branch: `feature/drive-sync`. Approved design (2026-12-23): canvas "Billable onboarding and guided tour", https://claude.ai/artifact/6nxGqg2phdgxrpGP7cjM2G. It replaces the canvas linked in `plan.md`, which could not be opened.

## Baseline
- Commit `87af61b`: 63 files, 759 tests, all passing (2026-12-23). No pre-existing failures.

## Features

| # | Feature | Acceptance (from plan.md) | Status | Model |
|---|---|---|---|---|
| 1 | Onboarding state | `local/onboarding` doc, `DOCS.onboarding`, pure `shouldShowWelcome`, `checklistItems`, `nextTourStep`, `badgeState`; never syncs | unit-tested | sonnet |
| 2 | Sidebar sync badge | Synced · Ns ago / Syncing… / Offline / This device only; follows engine status; click opens Settings → Sync | unit + integration tested | sonnet; int tests opus |
| 3 | Welcome popup | canvas markup, three actions, first-run detection, skipped for existing users | unit + integration tested | opus |
| 4 | Restore flow | read-only `previewRemote()`; counts, devices, empty Drive, Back; Replace on confirm | unit + integration tested | opus |
| 5 | Guided tour | spotlight, 5 steps, Skip, Back/Next, Finish / Turn on sync, Replay in Settings, repositions on resize | unit + integration tested | opus |
| 6 | Checklist | data-driven ticks, progress, Start links, sync banner, dismiss, live updates | unit + integration tested | sonnet |
| 7 | Polish and verification | dark theme, keyboard only, reduced motion, desktop rebuild; real-account run needs the user | done, except the installer and the real-account run (user's PC) | main |

## Assumptions
- The plan's tour checkbox ("if the box is ticked") is not defined anywhere, so it is left out; the tour starts by itself on a first run. Accepted with the design.
- The receipt icon replaces the 🧾 emoji, and the badge replaces the rail footer text, as drawn.
- The badge has only the plan's four states. Paused, error and signed-out-while-on all show "Offline", with the real reason in the tooltip and accessible name; the Phase 7 nav dot stays in the DOM for errors.
- Phone-width layouts are not drawn; they follow the app's existing 720 px breakpoint.

## Log
- 2026-12-23 Feature 1 verified by main: 64 files / 779 passed; diff reviewed, no changes needed.
- 2026-12-23 Feature 2 verified by main: 66 files / 796 passed; build ok; badge looked at in Electron at 1280 px (scrolled) and 420 px. New reusable harness `tests/helpers/onboardingApp.js`.
- 2026-12-23 Feature 3 verified by main: 68 files / 858 passed; build ok; smoke OK; popup looked at in Electron (light, dark, 1024x560). While checking it, the subagent clicked the Google button once in a real browser: Google's script loaded and its popup closed at once, no account was used. Suggestion (not done): `renderInvoices` should tolerate a synced invoice without `totalHours`.
- 2026-12-23 Feature 4 verified by main: 70 files / 908 passed; build ok; smoke OK; engine, runtime and controller diffs reviewed. The cumulative integration tests (features 1–4) are not written yet. Back from the Restore screen keeps the Google sign-in, because signing out revokes the grant for the user's other devices; Back from the empty screen forgets it, so another account can be picked. Known small gap: Back pressed in the instant an automatic retry starts can still let that restore complete, with sync off.
- 2026-12-23 Moved to a cloud session (Linux, branch `feature/drive-sync-usev1y`). Linux baseline: 907 of 908. `tests/unit/step15-navigation.test.js` "look-alike paths" fails there only because it builds a file URL from a `C:\\` path; it passes on Windows and is left alone.
- 2026-12-23 Feature 4 integration tests verified by main: `tests/integration/onboarding8-restore-app.test.js`, 15 tests; 71 files / 922 passed + the Windows-only one. No app bugs found.
- 2026-12-23 Feature 5 verified by main: 72 files / 954 passed + the Windows-only one; build ok; diff reviewed; all five steps looked at in Chromium (1280x800 light and dark, 1024x560, 390x844). The tour does not make `.app` inert (existing tests need it usable once the welcome closes): the scrim blocks clicks and the focus trap keeps the keyboard in. On low windows the coach mark covers the lower part of the target. Wording not in the design, to confirm: the Settings card "Guided tour" / "Five short steps through the main screens." and the toast when the end of the tour cannot be stored. The approved step 5 text still says "Turn on sync" when sync is already on.
- 2026-12-23 Feature 5 integration tests verified by main: `tests/integration/onboarding8-tour-app.test.js`, 15 tests; 73 files / 969 passed + the Windows-only one. No app bugs found.
- 2026-12-23 Feature 6 verified by main: 74 files / 991 passed + the Windows-only one; build ok; diff reviewed; looked at in Chromium (1280 light and dark, 1024, 390, with the tour on top, dismissed = unchanged from before). Main fixed a race in one of the new unit tests (it read a listener's list before the listener had run; the app was right). Two columns from 1140 px; below that the checklist stacks above the timer. A resumed tour now switches off the browser's scroll restoration, which hid the target after a reload. To do in feature 7: during the tour, a window that gets narrower can leave the target partly below the fold.
- 2026-12-23 Feature 6 integration tests verified by main: `tests/integration/onboarding8-checklist-app.test.js`, 15 tests, incl. first launch → tour → every Start button through the real forms → a generated invoice → sync. No app bugs found.
- 2026-12-23 Feature 7: brand mark and name stay together at 720 px and below; the tour brings its target back when the window width changes. Checked in Chromium on the built app: axe (WCAG 2.2 A/AA) finds nothing on the welcome, restore, empty-Drive, tour, checklist and rail in light and dark; keyboard-only run from the welcome to the dismissed checklist; no onboarding animation with reduced motion.
- 2026-12-23 Final run (Linux): 75 files, 1007 of 1008 passed; the one failure is the Windows-only path test. Build ok, desktop smoke OK. Still to do on the user's PC: `npm run dist` and the manual run on the real Google account.
- Suggestions outside the plan (not done): `renderInvoices` should tolerate a synced invoice without `totalHours`; an exception in a screen's store listener can fail a sync cycle; the date picker icon is dark on dark in the dark theme (no `color-scheme`).
- Hand-off for features 5–7. The local design renders are not in Git; these are the approved values (canvas above):
  - **Tour:** scrim `rgba(10,12,18,.58)` light, `rgba(4,5,9,.7)` dark. Spotlight: 2 px ring `#7C93FF` (dark `#98ABFF`), 6 px around the target, 18 px radius (14 for the badge), dimming by a large box-shadow. Coach mark: 400 px, caret, "Step N of 5", "Skip tour" (not on step 5), Fraunces 21 title, body, 5 progress bars, Back (not on step 1) / Next.
    1. Settings, business details card: "Add your business details" / "Your name and email go at the top of every invoice. Fill them in once, and Billable reuses them."
    2. Clients, add-client card: "Add the people you bill" / "Each client keeps their own hours, expenses and invoices. A name is enough to start."
    3. Track, timer card: "Track time as you work" / "Pick a client and start the timer. If you forget, log the hours by hand just below."
    4. Invoices, generate card: "Turn a month into an invoice" / "Choose a client and a month, check the preview, then save the PDF. Tax is worked out for you."
    5. Sidebar badge, coach mark to its right: "Pick up where you left off" / "This badge shows whether your work is synced. Turn on sync, then open Billable on the web or another computer to carry on there." Buttons: Back, Finish, Turn on sync (hidden when sync is on).
  - **Tour start:** `finishWelcome()` stores `tourStep: 1`. Start from `onOnboardingChange` when it becomes 1, and from `getOnboarding()` at boot. The success toast after a restore must not be hidden by the tour.
  - **Checklist:** Track screen, right column 332 px (left about 608 px at 1280 wide). Blue `#3452E1` banner "Sync desktop and web" / "Keep the same clients, hours and invoices on both, through your own Google Drive." with a white "Turn on sync". Card "Get set up" with × ("Dismiss the getting-started list"), "2 of 5 done", 6 px green bar, five 48 px rows: done = green check and strikethrough; next = accent-soft row with a Start button. `state.entries` is a filtered, limited list, so count from the store.
  - **Polish:** at 720 px and below, the brand mark and name are pushed apart; keep them together.
  - The Windows installer (`npm run dist`) and the real-account run need the user's PC.
