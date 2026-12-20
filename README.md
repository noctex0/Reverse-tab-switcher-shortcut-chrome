# Reverse Tab Switcher

A lightweight Google Chrome (Manifest V3) extension that labels the **9 rightmost unpinned, non-collapsed tabs** in every normal window `[9]` through `[1]` from right to left (`[1]` on the far right) and maps `Alt+1`–`Alt+9` and `Alt+0` for instant recency-first navigation and last-active tab toggling.

## Features

- **Right-to-Left Tab Numbering (`[9]` … `[1]`)**: The rightmost unpinned tab is always `[1]`, the second from the right is `[2]`, and so on up to `[9]`. Tabs 10+ from the right have no prefix.
- **Pinned & Collapsed-Group Tabs Excluded**: Pinned tabs and tabs inside collapsed tab groups (`tabGroups`) are excluded from `[1]`–`[9]` prefixes, `Alt+1`–`Alt+9` switching, and `Alt+0` MRU targeting so your fixed pinned tabs and collapsed groups never shift or interrupt your active working set. Pressing `Alt+0` while focused on a pinned tab jumps to the most recently active unpinned, non-collapsed tab.
- **Instant Existing-Tab Injection**: Uses the `"scripting"` permission with HTTP/HTTPS `host_permissions` (`minimum_chrome_version: "102"`) to inject `content.js` across all frames (`all_frames: true`) into already-open normal-window web tabs immediately upon install or update—no manual refresh needed.
- **Last-Active Tab Toggle (`Alt+0`)**: Bounces back and forth between the two most recently active tabs in the current normal window, with automatic fallback if a previous tab was closed.
- **Popup Controls & Shortcut Status**: Toggle `[1]`–`[9]` title prefixes on or off anytime without disabling keyboard shortcuts, inspect live shortcut bindings, and jump straight to `chrome://extensions/shortcuts`.
- **SPA & Lifecycle Safe**: Handles dynamic SPAs (YouTube, Gmail, GitHub, etc.), empty titles, real titles starting with `[1]`–`[9]`, `bfcache` back/forward restores, and prerendered tabs.

## Project Structure

```text
reverse-tab-switcher/
├── .gitignore
├── ARCHITECTURE.md
├── README.md
├── jsconfig.json
├── package.json
├── src/
│   ├── background.js
│   ├── content.js
│   ├── manifest.json
│   ├── popup.html
│   └── popup.js
└── tests/
    └── extension.test.js
```

## Installation (Developer Mode)

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `reverse-tab-switcher/src`.
4. Open tabs in any normal window—already-open HTTP/HTTPS tabs will immediately show `[9]`…`[1]` from right to left.

## Keyboard Shortcut Setup

Chrome MV3 allows at most **4** `suggested_key` bindings in `manifest.json`:

- **Auto-bound on install**: `Alt+1`, `Alt+2`, `Alt+3`, and `Alt+4` (unless another extension or OS shortcut already claimed them).
- **Automatic webpage fallback (`all_frames: true`) for `Alt+1`–`Alt+9` and `Alt+0`**: On standard HTTP/HTTPS web pages (including nested iframes) where `content.js` is active, trusted `Alt+Digit` keydowns for any unbound command—including `Alt+5`–`Alt+9` and `Alt+0`, or any of `Alt+1`–`Alt+4` if unbound due to conflict—work out of the box via a capture-phase `keydown` fallback (`FALLBACK_COMMAND`). The fallback only calls `preventDefault()` for commands known to be unbound in Chrome and checks `chrome.commands.getAll()` so bound or remapped shortcuts never double-fire or get swallowed.
- **Recommended one-time setup for full Chrome coverage**: Open the extension popup and click **Configure Shortcuts** (or visit `chrome://extensions/shortcuts`) to bind:
  - **Switch to 5th–9th tab from right**: `Alt+5` through `Alt+9`
  - **Toggle last active tab**: `Alt+0`
  Binding them in `chrome://extensions/shortcuts` ensures `Alt+5`–`Alt+9` and `Alt+0` also work when focused on `chrome://` pages, the New Tab page, the Chrome Web Store, or discarded tabs where content scripts cannot run.

### Windows Tip: Remap `Ctrl+1–8` with AutoHotkey v2

If you prefer `Ctrl+1`–`Ctrl+8` on Windows (and want to bypass Chrome's built-in left-to-right `Ctrl+1–8` bindings), you can forward them to `Alt+1`–`Alt+8` in Chrome using AutoHotkey v2. Be sure to release `Ctrl` (`{Ctrl up}`) before sending `!1` so Windows does not send `Ctrl+Alt+1`:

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

> **Note:** On Windows, Chrome shortcuts using `Alt+1`–`Alt+9` require top-row digits (not the Numpad) and Left `Alt` (Right `Alt` / `AltGr` on many non-US keyboard layouts acts as `Ctrl+Alt`).

## Development & Testing

Run the automated test suite (Node.js 18+ required, zero runtime dependencies):

```bash
cd reverse-tab-switcher
node --test tests/*.test.js
```

Or via npm:

```bash
npm test
```

For VS Code IntelliSense over `src/` with `jsconfig.json` (`checkJs: true`), optionally install Chrome type definitions:

```bash
npm install -D @types/chrome
```

## Known Limitations

- **Restricted Pages**: Chrome blocks content scripts and `chrome.scripting` on internal pages (`chrome://`, `chrome-extension://`, `edge://`, and the Chrome Web Store). Those tabs will not show `[1]`–`[9]` title prefixes, though switching from them via bound Chrome shortcuts (`Alt+1`–`Alt+4` auto-bound; `Alt+5`–`Alt+9` and `Alt+0` once bound in `chrome://extensions/shortcuts`) still works (the automatic `all_frames: true` webpage keydown fallback only runs on HTTP/HTTPS pages).
- **Non-HTML Documents**: Raw `.xml` and `.svg` documents are intentionally skipped so setting `document.title` does not inject visible `<svg><title>` tooltips.
- **Discarded Tabs (Memory Saver)**: Discarded tabs have no active renderer, so their tab-strip title retains its previous prefix until the tab is reactivated or reloaded.
- **Incognito Mode**: By default Chrome runs MV3 extensions in spanning incognito mode (disabled unless allowed per extension in `chrome://extensions`). `chrome://extensions/shortcuts` cannot be opened directly inside an incognito window.

## License

MIT
