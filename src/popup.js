/**
 * Reverse Tab Switcher - Popup Script (ESM)
 */

export const SHORTCUTS_URL = 'chrome://extensions/shortcuts';

export const AUTO_COMMANDS = [
  { name: 'switch-tab-1', label: 'Alt+1' },
  { name: 'switch-tab-2', label: 'Alt+2' },
  { name: 'switch-tab-3', label: 'Alt+3' },
  { name: 'switch-tab-4', label: 'Alt+4' }
];

export const MANUAL_COMMANDS = [
  { name: 'switch-tab-5', label: 'Alt+5' },
  { name: 'switch-tab-6', label: 'Alt+6' },
  { name: 'switch-tab-7', label: 'Alt+7' },
  { name: 'switch-tab-8', label: 'Alt+8' },
  { name: 'switch-tab-9', label: 'Alt+9' },
  { name: 'toggle-last-tab', label: 'Alt+0' }
];

/**
 * @param {string | undefined} rawUrl
 * @returns {boolean}
 */
export function isWebStoreUrl(rawUrl) {
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' &&
        (parsed.pathname === '/webstore' ||
          parsed.pathname.startsWith('/webstore/')))
    );
  } catch {
    return false;
  }
}

/**
 * Formats an informational notice for restricted, pinned, or discarded active tabs.
 * @param {chrome.tabs.Tab | undefined} tab
 * @returns {string | null}
 */
export function formatTabNotice(tab) {
  if (!tab) {
    return null;
  }
  const url = tab.url || tab.pendingUrl || '';

  if (tab.pinned) {
    return 'This tab is pinned. Pinned tabs are excluded from [1]\u2013[9] badges, Alt+1\u20139, and Alt+0 history (Alt+0 jumps to the last unpinned tab).';
  }
  if (tab.discarded) {
    return 'This tab is sleeping (discarded). Its [1]\u2013[9] badge updates when you activate it.';
  }
  if (!url) {
    return null;
  }
  if (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('devtools://') ||
    url.startsWith('about:') ||
    url.startsWith('view-source:') ||
    isWebStoreUrl(url)
  ) {
    return 'Chrome blocks title badges on internal and Web Store pages. Switching with Alt+1\u20139 and Alt+0 still works.';
  }
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return 'Title badges only appear on http:// and https:// pages, though keyboard switching still works.';
  }
  return null;
}

/**
 * Summarizes bound, custom-remapped, and unbound shortcut status for the popup UI.
 * @param {chrome.commands.Command[]} commands
 * @returns {{ autoText: string, autoClass: string, manualText: string, manualClass: string }}
 */
export function summarizeCommandStatuses(commands) {
  const byName = new Map(
    (Array.isArray(commands) ? commands : []).map((cmd) => [
      cmd.name,
      cmd.shortcut || ''
    ])
  );

  const exactAuto = [];
  const customAuto = [];
  const unboundAuto = [];
  for (const item of AUTO_COMMANDS) {
    const bound = byName.get(item.name) || '';
    if (!bound) {
      unboundAuto.push(item.label);
    } else if (bound === item.label) {
      exactAuto.push(item.label);
    } else {
      customAuto.push('Custom (' + bound + ')');
    }
  }

  let autoText;
  let autoClass;
  if (exactAuto.length === AUTO_COMMANDS.length) {
    autoText = 'Bound (4/4)';
    autoClass = 'status-value is-ok';
  } else {
    const parts = [];
    if (exactAuto.length > 0) {
      parts.push(exactAuto.length + '/4 bound');
    }
    if (customAuto.length > 0) {
      parts.push(customAuto.join(', '));
    }
    if (unboundAuto.length > 0) {
      parts.push(unboundAuto.join(', ') + ' unbound');
    }
    autoText = parts.join('; ');
    autoClass =
      unboundAuto.length > 0 ? 'status-value is-warn' : 'status-value is-ok';
  }

  const exactManual = [];
  const customManual = [];
  const unboundManual = [];
  for (const item of MANUAL_COMMANDS) {
    const bound = byName.get(item.name) || '';
    if (!bound) {
      unboundManual.push(item.label);
    } else if (bound === item.label) {
      exactManual.push(item.label);
    } else {
      customManual.push('Custom (' + bound + ')');
    }
  }

  let manualText;
  let manualClass;
  if (exactManual.length === MANUAL_COMMANDS.length) {
    manualText = 'Bound (6/6)';
    manualClass = 'status-value is-ok';
  } else if (unboundManual.length === MANUAL_COMMANDS.length) {
    manualText = '0/6 in Chrome (web fallback active)';
    manualClass = 'status-value is-warn';
  } else if (unboundManual.length === 0) {
    const parts = [];
    if (exactManual.length > 0) {
      parts.push(exactManual.length + '/6 bound');
    }
    if (customManual.length > 0) {
      parts.push(customManual.join(', '));
    }
    manualText = parts.join('; ');
    manualClass = 'status-value is-ok';
  } else {
    const boundCount = exactManual.length + customManual.length;
    const details =
      customManual.length > 0
        ? customManual.join(', ') + '; web fallback active'
        : 'web fallback active';
    manualText = boundCount + '/6 in Chrome (' + details + ')';
    manualClass = 'status-value is-warn';
  }

  return {
    autoText,
    autoClass,
    manualText,
    manualClass
  };
}

/**
 * Finds an already-open Chrome Shortcuts tab if one exists.
 * @param {typeof chrome} [chromeApi]
 * @returns {Promise<chrome.tabs.Tab | undefined>}
 */
export async function findExistingShortcutsTab(chromeApi = chrome) {
  try {
    const allTabs = await chromeApi.tabs.query({});
    return allTabs.find(
      (tab) => typeof tab.url === 'string' && tab.url.startsWith(SHORTCUTS_URL)
    );
  } catch {
    return undefined;
  }
}

/**
 * Initializes popup state, listeners, and command/tab inspection.
 * @param {{
 *   doc?: Document,
 *   win?: Window,
 *   chromeApi?: typeof chrome
 * }} [options]
 */
export async function initPopup(options = {}) {
  const doc = options.doc || document;
  const win = options.win || window;
  const chromeApi = options.chromeApi || chrome;

  const toggleInput = /** @type {HTMLInputElement | null} */ (
    doc.getElementById('toggle-badges')
  );
  const errorBanner = doc.getElementById('error-banner');
  const tabNotice = doc.getElementById('tab-notice');
  const statusAuto = doc.getElementById('status-auto');
  const statusManual = doc.getElementById('status-manual');
  const openShortcutsBtn = doc.getElementById('open-shortcuts');
  const shortcutsFallback = doc.getElementById('shortcuts-fallback');

  let isSaving = false;

  /**
   * @param {string} message
   */
  function showError(message) {
    if (!errorBanner) {
      return;
    }
    errorBanner.textContent = message;
    errorBanner.hidden = false;
  }

  function clearError() {
    if (!errorBanner) {
      return;
    }
    errorBanner.textContent = '';
    errorBanner.hidden = true;
  }

  /**
   * @param {string} message
   */
  function showTabNotice(message) {
    if (!tabNotice) {
      return;
    }
    tabNotice.textContent = message;
    tabNotice.hidden = false;
  }

  /**
   * @param {string} prefixText
   */
  function showShortcutsFallback(prefixText) {
    if (!shortcutsFallback) {
      return;
    }
    shortcutsFallback.textContent = '';
    shortcutsFallback.append(doc.createTextNode(prefixText + ' '));
    const code = doc.createElement('code');
    code.textContent = SHORTCUTS_URL;
    shortcutsFallback.append(code);
    shortcutsFallback.hidden = false;
  }

  async function loadToggleState() {
    if (!toggleInput) {
      return;
    }
    try {
      const stored = await chromeApi.storage.local.get({ badgesEnabled: true });
      toggleInput.checked = Boolean(stored.badgesEnabled);
      toggleInput.disabled = false;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      showError('Could not load badge setting: ' + detail);
    }
  }

  async function loadShortcutStatus() {
    if (!statusAuto || !statusManual) {
      return;
    }
    try {
      const commands = await chromeApi.commands.getAll();
      const summary = summarizeCommandStatuses(commands);
      statusAuto.textContent = summary.autoText;
      statusAuto.className = summary.autoClass;
      statusManual.textContent = summary.manualText;
      statusManual.className = summary.manualClass;
    } catch {
      statusAuto.textContent = 'Unavailable';
      statusManual.textContent = 'Unavailable';
    }
  }

  async function loadActiveTabNotice() {
    try {
      const tabs = await chromeApi.tabs.query({
        active: true,
        currentWindow: true
      });
      const message = formatTabNotice(tabs[0]);
      if (message) {
        showTabNotice(message);
      }
    } catch {
      // Ignore tab query errors in restricted contexts.
    }
  }

  async function handleToggleChange() {
    if (!toggleInput || isSaving) {
      return;
    }
    const nextEnabled = toggleInput.checked;
    const prevEnabled = !nextEnabled;

    isSaving = true;
    toggleInput.disabled = true;
    clearError();

    try {
      await chromeApi.storage.local.set({ badgesEnabled: nextEnabled });
    } catch (err) {
      toggleInput.checked = prevEnabled;
      const detail = err instanceof Error ? err.message : String(err);
      showError('Failed to update badge setting: ' + detail);
    } finally {
      isSaving = false;
      toggleInput.disabled = false;
      if (doc.activeElement === doc.body) {
        toggleInput.focus();
      }
    }
  }

  async function handleOpenShortcuts() {
    clearError();
    try {
      const existingTab = await findExistingShortcutsTab(chromeApi);
      if (existingTab && typeof existingTab.id === 'number') {
        if (typeof existingTab.windowId === 'number') {
          await chromeApi.windows.update(existingTab.windowId, {
            focused: true
          });
        }
        await chromeApi.tabs.update(existingTab.id, { active: true });
        win.close();
        return;
      }

      if (chromeApi.extension?.inIncognitoContext) {
        showShortcutsFallback(
          'Cannot open shortcuts inside Incognito. Open a regular window and visit:'
        );
        return;
      }

      await chromeApi.tabs.create({ url: SHORTCUTS_URL });
      win.close();
    } catch {
      showShortcutsFallback(
        'Could not open the Shortcuts page automatically. Open this URL in Chrome:'
      );
    }
  }

  /**
   * @param {Record<string, chrome.storage.StorageChange>} changes
   * @param {string} areaName
   */
  function handleStorageChanged(changes, areaName) {
    if (
      areaName === 'local' &&
      changes.badgesEnabled &&
      toggleInput &&
      !isSaving
    ) {
      toggleInput.checked = Boolean(changes.badgesEnabled.newValue);
    }
  }

  if (!chromeApi || !chromeApi.runtime?.id) {
    showError('Extension runtime is unavailable.');
    return {
      handleToggleChange,
      handleOpenShortcuts,
      loadToggleState,
      loadShortcutStatus,
      loadActiveTabNotice,
      cleanup: () => {}
    };
  }

  if (toggleInput) {
    toggleInput.addEventListener('change', handleToggleChange);
  }
  if (openShortcutsBtn) {
    openShortcutsBtn.addEventListener('click', handleOpenShortcuts);
  }
  if (chromeApi.storage?.onChanged) {
    chromeApi.storage.onChanged.addListener(handleStorageChanged);
  }

  function cleanup() {
    if (toggleInput) {
      toggleInput.removeEventListener('change', handleToggleChange);
    }
    if (openShortcutsBtn) {
      openShortcutsBtn.removeEventListener('click', handleOpenShortcuts);
    }
    if (chromeApi.storage?.onChanged) {
      chromeApi.storage.onChanged.removeListener(handleStorageChanged);
    }
  }

  await Promise.all([
    loadToggleState(),
    loadShortcutStatus(),
    loadActiveTabNotice()
  ]);

  return {
    handleToggleChange,
    handleOpenShortcuts,
    loadToggleState,
    loadShortcutStatus,
    loadActiveTabNotice,
    cleanup
  };
}

if (
  typeof document !== 'undefined' &&
  typeof document.getElementById === 'function' &&
  Boolean(document.getElementById('toggle-badges')) &&
  typeof chrome !== 'undefined'
) {
  initPopup();
}
