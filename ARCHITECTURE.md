# Architecture — Reverse Tab Switcher

## Overview

Reverse Tab Switcher is a zero-build Google Chrome **Manifest V3** extension structured into three runtime surfaces plus a Node.js unit test suite:

1. **Service Worker (`src/background.js`, ES module)**: Encapsulated in `createBackgroundController(chromeApi)` for full runtime testability; tracks tab order per normal window, computes right-to-left `[1]`–`[9]` badges (excluding pinned and collapsed-group tabs), maintains a persistent per-window MRU history in `chrome.storage.session` (`minimum_chrome_version: "102"`), and handles `Alt+1`–`Alt+9` and `Alt+0` commands.
2. **Content Script (`src/content.js`, classic script, `all_frames: true`)**: In the top frame, manages `document.title` prefixes using a single unified `MutationObserver`, whitespace normalization, `syncSeq` ordering, `bfcache`/`prerendering` lifecycle hooks, and extension-reload invalidation cleanup. In every frame (top + iframes), attaches `createFallbackKeyHandler` for trusted unbound `Alt+1`–`Alt+9`/`Alt+0` keydowns.
3. **Action Popup (`src/popup.html`, `src/popup.js`)**: Provides an accessible `role="switch"` toggle for `badgesEnabled` in `chrome.storage.local`, inspects live shortcut bindings via `chrome.commands.getAll()`, explains restricted-tab limitations, and focuses or opens `chrome://extensions/shortcuts`.

---

## Event & Data Flow

```text
Chrome Events (tabs.*, tabGroups.*, windows.onRemoved, storage.onChanged)
   │
   ▼
background.js: scheduleWindowSync(windowId)  [60ms debounce + monotonic syncGen]
   │  filters: normal windows, !tab.pinned, !tab.discarded, http(s) non-Web-Store
   ▼
tabs.sendMessage(tabId, { type: "SYNC_BADGE", badge })
   │
   ▼
content.js: applyBadge(badge)  [syncSeq guard, HTMLDocument check, single takeRecords()]
   │
   ▼
document.title  <── self-healed by unified MutationObserver (with burst circuit breaker)
```

---

## Service Worker (`src/background.js`)

### Synchronous Top-Level Listener Registration
MV3 service workers can terminate after ~30 seconds of idle time and restart on any incoming event. All Chrome event listeners (`tabs.*`, `tabGroups.*`, `windows.*`, `commands.onCommand`, `runtime.onMessage`, `runtime.onInstalled`, `runtime.onStartup`, `storage.onChanged`) are registered **synchronously at module top level** via `createBackgroundController(chrome).register()` behind a defensive runtime guard (`chrome?.runtime?.id`, `tabs`, `storage`, `commands`, `windows`, `scripting`) so pure helpers and the full runtime controller remain directly importable in Node.js tests.

### Right-to-Left Indexing, Pinned Tabs & Collapsed `tabGroups` Exclusion
- Only unpinned tabs (`!tab.pinned`) outside collapsed tab groups (`!(tab.groupId >= 0 && collapsedGroupIds?.has(tab.groupId))`) participate in `[1]`–`[9]` badge numbering and `Alt+1`–`Alt+9` switching.
- `syncWindow`, `switchToPosition`, `toggleLastTab`, and `GET_MY_BADGE` query `chrome.tabGroups.query({ windowId })` to identify collapsed groups (`group.collapsed === true`), and `tabGroups.onUpdated` / `tabGroups.onRemoved` trigger `scheduleWindowSync(group.windowId)` whenever groups expand, collapse, or close.
- Tabs are explicitly sorted ascending by `tab.index`.
- For `U` eligible tabs, the tab at sorted position `i` has reverse position `pos = U - 1 - i`. If `pos < 9`, its badge is `pos + 1` (`1` on the far right through `9`); otherwise its badge is `null`.
- Pinned tabs and collapsed-group tabs always receive `badge: null`.
- `Alt+N` (`resolveTargetTabForPosition(tabs, N, collapsedGroupIds)`) resolves the `(U - N)`-th eligible tab and calls `chrome.tabs.update(tab.id, { active: true })` only when a valid tab with `id >= 0` exists (never calling `tabs.update(undefined)`).

### Filtered `tabs.onUpdated`
Updating `document.title` inside `content.js` causes Chrome to emit `tabs.onUpdated` with `changeInfo.title`. Listening to unfiltered `onUpdated` would create an infinite `title -> SYNC_BADGE -> title` feedback loop. `background.js` therefore triggers a window sync **only** when:
- `changeInfo.status === 'complete'`, OR
- `changeInfo.pinned !== undefined`, OR
- `changeInfo.discarded === false`, OR
- `changeInfo.url !== undefined`.

### `syncGen` Concurrency Protection & Debounce
`scheduleWindowSync(windowId)` coalesces rapid tab events over a 60 ms timer. Because `tabs.query` and `storage.local.get` are asynchronous, each window tracks a monotonically increasing `syncGen` counter:
1. A new sync snapshots `gen = nextSyncGen(windowId)` before awaiting storage or `tabs.query`.
2. After awaiting, if `windowSyncGen.get(windowId) !== gen`, the stale pass exits immediately before sending any `SYNC_BADGE` messages, and the per-tab dispatch loop re-checks `windowSyncGen.get(windowId) !== gen` before each `tabs.sendMessage` call.
3. Toggling `badgesEnabled` (`storage.onChanged` or `SYNC_ALL`) cancels pending debounce timers and bumps `syncGen` so stale in-flight syncs cannot restore old badges.

### Window Focus & Closing Races
- **Normal-window lookup**: `chrome.windows.getLastFocused({ windowTypes: ['normal'] })` wrapped in `try/catch` prevents undocked DevTools or popup windows from hijacking `Alt+1`–`Alt+9` / `Alt+0` (unlike `tabs.query({ lastFocusedWindow: true })`, which targets DevTools/popups). Non-`normal` windows are skipped in sync and MRU tracking.
- **`isWindowClosing` guard**: `tabs.onRemoved` returns immediately when `removeInfo.isWindowClosing === true`, avoiding spurious window re-syncs and preventing `tabs.onRemoved` from writing back to `chrome.storage.session` after `windows.onRemoved` deletes the window's MRU entry.
- **Cross-window moves & replacement**: `tabs.onDetached` removes the tab from `oldWindowId`'s MRU and re-syncs `oldWindowId`; `tabs.onAttached` syncs `newWindowId` (and records activation if active); `tabs.onReplaced(addedTabId, removedTabId)` swaps IDs in MRU history and syncs the window.

### Serialized `chrome.storage.session` MRU Queue (`Alt+0`)
- All MRU reads and writes (`onActivated`, `onRemoved`, `onDetached`, `onReplaced`, `windows.onRemoved`, cold-start seeding, and `Alt+0` `toggleLastTab`) run through a **single serialized promise queue** so overlapping events never overwrite each other in `chrome.storage.session`.
- Each normal window stores up to **50** recent **unpinned** tab IDs (`TAB_ID_NONE` / negative IDs and pinned tabs are ignored). When a tab is pinned (`onUpdated` with `changeInfo.pinned === true`), it is removed from the window's MRU history; when unpinned while active, it is pushed into MRU. If the user presses `Alt+0` while focused on a pinned tab, `pickLastActiveTab` jumps to the most recently active live unpinned tab.
- `toggleLastTab` queries live tabs and collapsed tab groups in the target normal window, builds a `liveEligibleIds` `Set` (`!t.pinned && !collapsedGroupIds.has(t.groupId)`), and scans MRU candidates excluding the currently active tab—verifying `liveEligibleIds.has(candidateId)` so a detached, pinned, or collapsed-group tab is never activated, and wrapping `tabs.update` in `try/catch` to prune dead IDs and fall back cleanly.
- On `runtime.onInstalled`, `runtime.onStartup`, and `windows.onCreated`, the worker proactively seeds active unpinned tabs of normal windows into `storage.session` so the very first `A -> B -> Alt+0` switch works immediately after browser restart.

### Auto-Injection on Install
`runtime.onInstalled` queries normal windows via `chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })`, filters `!tab.discarded && isInjectableUrl(tab.url)` (HTTP/HTTPS only, excluding the Chrome Web Store and non-normal popup/app windows), injects `content.js` via `chrome.scripting.executeScript` with `target: { tabId, allFrames: true }` and `Promise.allSettled`, and runs `syncAllWindows()`.

### Synchronous `onMessage` Handling & `all_frames` Unbound-Shortcut Fallback
`chrome.runtime.onMessage` remains synchronous, returning `true` only for handled async message types (`GET_MY_BADGE`, `GET_UNBOUND_COMMANDS`, `SYNC_ALL`, `FALLBACK_COMMAND`) and running an async IIFE with `try/finally` so `sendResponse` is always called and ports never close prematurely. `SYNC_ALL` explicitly rejects senders with `sender.tab` so content scripts cannot trigger global re-syncs.

Because MV3 permits at most 4 `suggested_key` shortcuts (`Alt+1`–`Alt+4`) and conflicting extensions may steal one of those 4 slots, `content.js` (`all_frames: true`) and `background.js` cooperate so `Alt+1`–`Alt+9` and `Alt+0` work on HTTP/HTTPS pages (including inside iframes):
1. `content.js` runs `createTitleController` only in the top frame (`win.self === win.top`), while attaching `createFallbackKeyHandler` in every frame (top + iframes). It fetches unbound command names via `GET_UNBOUND_COMMANDS` on init and window `focus` (and via `GET_MY_BADGE.unboundCommands` in the top frame).
2. `createFallbackKeyHandler` registers a capture-phase `keydown` listener (`getFallbackCommandForKeyEvent(event, true)`) requiring `event.isTrusted === true`, `altKey && !ctrlKey && !metaKey && !shiftKey && !repeat && !isComposing`, mapping `Digit1..9` -> `'switch-tab-1..9'` and `Digit0` -> `'toggle-last-tab'` (rejecting `Numpad*`). It calls `event.preventDefault()` **only** if the command is currently in `unboundCommands`, then sends `{ type: 'FALLBACK_COMMAND', command }` (refreshing `unboundCommands` if `{ handled: false }`).
3. `background.js` whitelists `'switch-tab-1'`..`'switch-tab-9'` and `'toggle-last-tab'`, verifies `sender?.tab?.active === true`, valid `tab.id`/`tab.windowId`, and `isInjectableUrl(sender?.url || tab?.url)` (allowing iframes inside the active tab), checks `chrome.commands.getAll()` to return `{ handled: false }` if the command has a non-empty `shortcut`, and otherwise invokes shared `executeCommand(command, tab.windowId)`.
4. Binding `Alt+5`–`Alt+9` and `Alt+0` in `chrome://extensions/shortcuts` remains recommended so those shortcuts also work on `chrome://`, New Tab, Chrome Web Store, and discarded pages where `content.js` does not run.

---

## Content Script (`src/content.js`)

### Classic Script & Duplicate-Injection Safety
Chrome executes `manifest.json` `content_scripts` as **classic scripts**, not ES modules. `content.js` contains zero `import` or `export` statements.
- Runtime bootstrap is guarded by `typeof chrome !== 'undefined' && chrome?.runtime?.id` and `globalThis.__rtsInitialized` to prevent duplicate listeners after `chrome.scripting.executeScript` re-injection.
- Pure helpers (`normalizeTitle`, `formatBadgedTitle`, `isSupportedHtmlDocument`, `getFallbackCommandForKeyEvent`, `createTitleController`, `createFallbackKeyHandler`, `bootstrap`) are exposed on `globalThis.__rtsContentExports` so Node.js unit tests can load `content.js` inside `node:vm` without a browser.

### Document Filtering & Title State Machine
- **Non-HTML skip**: Bails immediately if `!(document instanceof HTMLDocument)`, `!document.documentElement`, or `document.documentElement.namespaceURI !== 'http://www.w3.org/1999/xhtml'`, preventing `.xml`/`.svg` title corruption.
- **Exact badge ownership (`appliedBadge` + `lastAppliedFullTitle`)**: Blindly stripping `/^\[\d\]\s*/` corrupts pages whose genuine title begins with `[1]`–`[9]` (for example, `[3] Bug fix`). `content.js` tracks `appliedBadge`, `lastAppliedFullTitle`, and `baseTitle`:
  - Only when `appliedBadge !== null` and `document.title === lastAppliedFullTitle` is the title recognized as our own badged string; otherwise `document.title` is captured as the fresh `baseTitle`.
  - Setting `badge = null` restores `baseTitle` only if `appliedBadge !== null`.
- **HTML whitespace normalization & empty titles**: HTML collapses ASCII whitespace (`[\t\n\f\r ]+`) and trims ends when writing `document.title`. `normalizeTitle` applies the exact same normalization so `document.title === targetTitle` converges reliably. Empty `baseTitle` formats as `"[N]"` (no trailing space).
- **`syncSeq` race protection**: A monotonic `syncSeq` counter ensures an in-flight `GET_MY_BADGE` response from startup cannot overwrite a newer `SYNC_BADGE` push received in the meantime.

### Unified `MutationObserver` & Circuit Breaker
A single `MutationObserver` observes:
- the current `<title>` element (`childList`, `characterData`, `subtree`), and
- `document.head` (`childList` only) — or `document.documentElement` (`childList` only) until `<head>` appears.

When `<head>` or `<title>` node identity changes (common in SPAs like React Helmet or Next.js), or when writing `document.title` creates a `<title>` inside a `<head>` that initially lacked one, `reconcileAndApply()` calls `ensureObserver()` after `writeTitle()` so the observer immediately binds to the new `<title>` node without losing `lastAppliedFullTitle` ownership checks. Writing `document.title` is followed immediately by a single `observer.takeRecords()` drain so the extension's own mutation does not re-trigger the observer. A write-burst circuit breaker (max writes per rolling window) stops runaway loops if hostile page scripts continuously overwrite `document.title`, and schedules a cooldown reapply timer.

### `bfcache`, Prerendering & Extension Reload Cleanup
- **`document.prerendering`**: If `true` at injection time, initialization is deferred until `prerenderingchange` (`{ once: true }`).
- **`bfcache`**: On `pagehide` (`event.persisted === true`), the observer disconnects before restoring `baseTitle` (if badged). On `pageshow` (`event.persisted === true`), `content.js` verifies `chrome.runtime?.id`, rebinds the observer, and re-requests `GET_MY_BADGE`.
- **Invalidated context & `cleanup()`**: Every observer, message, keydown, and lifecycle callback checks `if (!chrome.runtime?.id) { cleanup(); return; }`. On `cleanup()`, after disconnecting the observer (`disposed = true`), if `appliedBadge !== null && normalizeTitle(doc.title) === lastAppliedFullTitle`, `baseTitle` is cleanly restored without relying on spoofable page-visible `CustomEvent`s.

---

## Action Popup (`src/popup.html`, `src/popup.js`)

- **`initPopup({ doc, win, chromeApi })`**: Initializes the `badgesEnabled` `role="switch"` toggle, live shortcut status summary, active-tab notice, and **Configure** button, returning `{ handleToggleChange, handleOpenShortcuts, loadToggleState, loadShortcutStatus, loadActiveTabNotice, cleanup }`. Auto-runs in browser popups when `#toggle-badges` and `chrome` are present.
- **No redundant `SYNC_ALL` IPC**: `handleToggleChange()` updates `chrome.storage.local` (`{ badgesEnabled }`), reverting on error and relying on `background.js`'s `storage.onChanged` listener to re-sync all normal windows.
- **`summarizeCommandStatuses(commands)`**: Compares `chrome.commands.getAll()` shortcuts against exact `Alt+1`–`Alt+4` and `Alt+5`–`Alt+9`/`Alt+0` labels, surfacing custom-remapped shortcuts (`Custom (<shortcut>)`) and unbound manual shortcuts (`0/6 in Chrome (web fallback active)`).
- **`findExistingShortcutsTab(chromeApi)` & `formatTabNotice(tab)`**: Scans `chrome.tabs.query({})` directly for an existing `chrome://extensions/shortcuts` tab and surfaces contextual notices for pinned, discarded, internal/Web Store, or non-HTTP(S) tabs.

---

## Windows AutoHotkey v2 Integration

Chrome restricts extensions to at most 4 `suggested_key` entries and reserves `Ctrl+1`–`Ctrl+8` for left-to-right tab switching on Windows/Linux. Users who want `Ctrl+1`–`Ctrl+8` to act right-to-left in Chrome can use this AutoHotkey v2 script:

```ahk
#Requires AutoHotkey v2.0
#HotIf WinActive("ahk_exe chrome.exe")
^1::Send "{Ctrl up}!1"
^2::Send "{Ctrl up}!2"
^3::Send "{Ctrl up}!3"
^4::Send "{Ctrl up}!4"
^5::Send "{Ctrl up}!5"
^6::Send "{Ctrl up}!6"
^7::Send "{Ctrl up}!7"
^8::Send "{Ctrl up}!8"
#HotIf
```

Releasing `Ctrl` (`{Ctrl up}`) before sending `!1` prevents Windows from emitting `Ctrl+Alt+1`. Note also that Chrome's `Alt+1`–`Alt+9` bindings match top-row digits (not Numpad) and Left `Alt` (on non-US layouts, Right `Alt` / `AltGr` emits `Ctrl+Alt`).
