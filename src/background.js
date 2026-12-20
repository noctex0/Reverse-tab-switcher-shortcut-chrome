const MAX_BADGE = 9;
const DEBOUNCE_MS = 60;
const MRU_MAX_ENTRIES = 50;
const MRU_STORAGE_KEY = 'windowTabMru';
const BADGES_ENABLED_KEY = 'badgesEnabled';

const FALLBACK_ALLOWED_COMMANDS = new Set([
  'switch-tab-1',
  'switch-tab-2',
  'switch-tab-3',
  'switch-tab-4',
  'switch-tab-5',
  'switch-tab-6',
  'switch-tab-7',
  'switch-tab-8',
  'switch-tab-9',
  'toggle-last-tab',
]);

/**
 * Checks whether a Chrome tab, window, or group ID is a valid non-negative integer
 * (excluding chrome.tabs.TAB_ID_NONE / -1).
 * @param {unknown} id
 * @returns {id is number}
 */
function isValidId(id) {
  return typeof id === 'number' && Number.isInteger(id) && id >= 0;
}

/**
 * Checks whether a tab belongs to a collapsed tab group.
 * @param {{ groupId?: number } | null | undefined} tab
 * @param {Set<number> | null | undefined} collapsedGroupIds
 * @returns {boolean}
 */
function isTabInCollapsedGroup(tab, collapsedGroupIds) {
  return Boolean(
    collapsedGroupIds &&
      tab &&
      typeof tab.groupId === 'number' &&
      tab.groupId >= 0 &&
      collapsedGroupIds.has(tab.groupId)
  );
}

/**
 * Filters out pinned, collapsed-group, or invalid tabs and sorts the remaining
 * unpinned tabs left-to-right by their tab strip index.
 * @template {{ id?: number, index?: number, pinned?: boolean, groupId?: number }} T
 * @param {ReadonlyArray<T>} tabs
 * @param {Set<number> | null} [collapsedGroupIds=null]
 * @returns {T[]}
 */
function getSortedUnpinnedTabs(tabs, collapsedGroupIds = null) {
  if (!Array.isArray(tabs)) return [];
  return tabs
    .filter(
      (tab) =>
        tab &&
        isValidId(tab.id) &&
        !tab.pinned &&
        !isTabInCollapsedGroup(tab, collapsedGroupIds)
    )
    .slice()
    .sort((a, b) => {
      const idxDiff = (a.index ?? 0) - (b.index ?? 0);
      if (idxDiff !== 0) return idxDiff;
      return /** @type {number} */ (a.id) - /** @type {number} */ (b.id);
    });
}

/**
 * Computes reverse right-to-left badge assignments (`1`..`9` or `null`) keyed by tab ID.
 * Pinned and collapsed-group tabs always receive `null`.
 * When `badgesEnabled` is false, all tabs receive `null`.
 * @param {ReadonlyArray<{ id?: number, index?: number, pinned?: boolean, groupId?: number }>} tabs
 * @param {boolean} [badgesEnabled=true]
 * @param {Set<number> | null} [collapsedGroupIds=null]
 * @returns {Map<number, number | null>}
 */
export function computeTabBadges(tabs, badgesEnabled = true, collapsedGroupIds = null) {
  /** @type {Map<number, number | null>} */
  const badges = new Map();
  if (!Array.isArray(tabs)) return badges;

  for (const tab of tabs) {
    if (tab && isValidId(tab.id)) {
      badges.set(tab.id, null);
    }
  }

  if (!badgesEnabled) {
    return badges;
  }

  const unpinned = getSortedUnpinnedTabs(tabs, collapsedGroupIds);
  const total = unpinned.length;
  for (let i = 0; i < total; i += 1) {
    const reversePosition = total - i;
    if (reversePosition >= 1 && reversePosition <= MAX_BADGE) {
      badges.set(/** @type {number} */ (unpinned[i].id), reversePosition);
    }
  }

  return badges;
}

/**
 * Resolves the target unpinned, non-collapsed tab for a right-to-left position (`1`..`9`).
 * Pinned and collapsed-group tabs are excluded. Returns `null` when out of range or invalid.
 * @template {{ id?: number, index?: number, pinned?: boolean, groupId?: number }} T
 * @param {ReadonlyArray<T>} tabs
 * @param {number} position
 * @param {Set<number> | null} [collapsedGroupIds=null]
 * @returns {T | null}
 */
export function resolveTargetTabForPosition(tabs, position, collapsedGroupIds = null) {
  if (!Number.isInteger(position) || position < 1 || position > MAX_BADGE) {
    return null;
  }
  const unpinned = getSortedUnpinnedTabs(tabs, collapsedGroupIds);
  const targetIndex = unpinned.length - position;
  if (targetIndex < 0 || targetIndex >= unpinned.length) {
    return null;
  }
  return unpinned[targetIndex];
}

/**
 * Pushes a tab ID to the front of a per-window MRU history list (capped at `maxEntries`).
 * @param {ReadonlyArray<number> | undefined | null} history
 * @param {number} tabId
 * @param {number} [maxEntries=50]
 * @returns {number[]}
 */
export function pushWindowHistory(history, tabId, maxEntries = MRU_MAX_ENTRIES) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MRU_MAX_ENTRIES;
  const cleaned = Array.isArray(history)
    ? history.filter((id) => isValidId(id) && id !== tabId)
    : [];

  if (!isValidId(tabId)) {
    return cleaned.slice(0, limit);
  }

  return [tabId, ...cleaned].slice(0, limit);
}

/**
 * Removes a tab ID from a per-window MRU history list.
 * @param {ReadonlyArray<number> | undefined | null} history
 * @param {number} tabId
 * @returns {number[]}
 */
export function removeTabFromHistory(history, tabId) {
  if (!Array.isArray(history)) return [];
  return history.filter((id) => isValidId(id) && id !== tabId);
}

/**
 * Replaces `removedTabId` with `addedTabId` in-place inside an MRU history list,
 * preserving relative recency and deduplicating entries.
 * @param {ReadonlyArray<number> | undefined | null} history
 * @param {number} addedTabId
 * @param {number} removedTabId
 * @param {number} [maxEntries=50]
 * @returns {number[]}
 */
export function replaceTabInHistory(history, addedTabId, removedTabId, maxEntries = MRU_MAX_ENTRIES) {
  if (!Array.isArray(history)) return [];
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MRU_MAX_ENTRIES;
  /** @type {number[]} */
  const next = [];
  /** @type {Set<number>} */
  const seen = new Set();

  for (const id of history) {
    const mapped = id === removedTabId ? addedTabId : id;
    if (!isValidId(mapped) || seen.has(mapped)) continue;
    seen.add(mapped);
    next.push(mapped);
    if (next.length >= limit) break;
  }

  return next;
}

/**
 * Picks the most recent live tab ID in the same window that differs from `activeTabId`.
 * @param {ReadonlyArray<number> | undefined | null} history
 * @param {number} activeTabId
 * @param {Set<number> | ReadonlyArray<number> | null | undefined} [liveTabIds]
 * @returns {number | null}
 */
export function pickLastActiveTab(history, activeTabId, liveTabIds) {
  if (!Array.isArray(history)) return null;
  let liveSet = null;
  if (liveTabIds instanceof Set) {
    liveSet = liveTabIds;
  } else if (Array.isArray(liveTabIds)) {
    liveSet = new Set(liveTabIds);
  }

  for (const id of history) {
    if (!isValidId(id) || id === activeTabId) continue;
    if (liveSet && !liveSet.has(id)) continue;
    return id;
  }

  return null;
}

/**
 * Returns true if `url` is a standard HTTP/HTTPS URL that permits content script injection
 * (excluding Chrome Web Store pages).
 * @param {string | undefined | null} url
 * @returns {boolean}
 */
export function isInjectableUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'chromewebstore.google.com') {
    return false;
  }
  if (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) {
    return false;
  }

  return true;
}

/**
 * Creates the MV3 background controller bound to `chromeApi` for runtime registration and testing.
 * @param {typeof chrome} chromeApi
 */
export function createBackgroundController(chromeApi) {
  /** @type {Map<number, ReturnType<typeof setTimeout>>} */
  const windowSyncTimers = new Map();
  /** @type {Map<number, number>} */
  const windowSyncGen = new Map();

  /** @type {Promise<unknown>} */
  let mruQueue = Promise.resolve();
  let registered = false;

  /**
   * Serializes all chrome.storage.session MRU reads/writes (including toggleLastTab).
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueueMruTask(task) {
    const run = mruQueue.then(() => task(), () => task());
    mruQueue = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  /**
   * Advances and returns the monotonic sync generation for `windowId`.
   * @param {number} windowId
   * @returns {number}
   */
  function bumpSyncGen(windowId) {
    const next = (windowSyncGen.get(windowId) ?? 0) + 1;
    windowSyncGen.set(windowId, next);
    return next;
  }

  /**
   * Clears a pending debounce timer for `windowId` if present.
   * @param {number} windowId
   */
  function clearWindowDebounce(windowId) {
    const timer = windowSyncTimers.get(windowId);
    if (timer !== undefined) {
      clearTimeout(timer);
      windowSyncTimers.delete(windowId);
    }
  }

  /**
   * Reads the user's badge visibility preference from chrome.storage.local.
   * @returns {Promise<boolean>}
   */
  async function getBadgesEnabled() {
    try {
      const result = await chromeApi.storage.local.get({ [BADGES_ENABLED_KEY]: true });
      return result[BADGES_ENABLED_KEY] !== false;
    } catch {
      return true;
    }
  }

  /**
   * Reads the MRU map from chrome.storage.session.
   * @returns {Promise<Record<string, number[]>>}
   */
  async function readMruMap() {
    if (!chromeApi.storage?.session) return {};
    try {
      const result = await chromeApi.storage.session.get({ [MRU_STORAGE_KEY]: {} });
      const raw = result[MRU_STORAGE_KEY];
      return raw && typeof raw === 'object' ? { ...raw } : {};
    } catch {
      return {};
    }
  }

  /**
   * Writes the MRU map to chrome.storage.session.
   * @param {Record<string, number[]>} mruMap
   * @returns {Promise<void>}
   */
  async function writeMruMap(mruMap) {
    if (!chromeApi.storage?.session) return;
    try {
      await chromeApi.storage.session.set({ [MRU_STORAGE_KEY]: mruMap });
    } catch {
      // Ignore transient storage errors on teardown
    }
  }

  /**
   * Queries collapsed tab group IDs for `windowId` (or null if tabGroups API is unavailable).
   * @param {number} windowId
   * @returns {Promise<Set<number> | null>}
   */
  async function getCollapsedGroupIds(windowId) {
    if (!chromeApi.tabGroups?.query || !isValidId(windowId)) {
      return null;
    }
    try {
      const groups = await chromeApi.tabGroups.query({ windowId });
      /** @type {Set<number>} */
      const collapsed = new Set();
      if (Array.isArray(groups)) {
        for (const group of groups) {
          if (group && isValidId(group.id) && group.collapsed === true) {
            collapsed.add(group.id);
          }
        }
      }
      return collapsed;
    } catch {
      return null;
    }
  }

  /**
   * Returns all fallback-eligible command names that currently lack a bound Chrome shortcut.
   * @returns {Promise<string[]>}
   */
  async function getUnboundFallbackCommands() {
    const commands = (await chromeApi.commands?.getAll().catch(() => [])) ?? [];
    /** @type {Map<string, string>} */
    const shortcutByName = new Map();

    for (const cmd of commands) {
      if (cmd && typeof cmd.name === 'string') {
        shortcutByName.set(
          cmd.name,
          typeof cmd.shortcut === 'string' ? cmd.shortcut.trim() : ''
        );
      }
    }

    /** @type {string[]} */
    const unbound = [];
    for (const name of FALLBACK_ALLOWED_COMMANDS) {
      if ((shortcutByName.get(name) ?? '').length === 0) {
        unbound.push(name);
      }
    }
    return unbound;
  }

  /**
   * Synchronizes badges for all injectable, non-discarded tabs in a normal window.
   * Aborts if the window is non-normal, closed, or superseded by a newer syncGen.
   * @param {number} windowId
   * @returns {Promise<void>}
   */
  async function syncWindow(windowId) {
    if (!isValidId(windowId)) return;
    const gen = bumpSyncGen(windowId);

    const win = await chromeApi.windows.get(windowId).catch(() => null);
    if (!win || win.type !== 'normal') return;
    if (windowSyncGen.get(windowId) !== gen) return;

    const [badgesEnabled, tabs, collapsedGroupIds] = await Promise.all([
      getBadgesEnabled(),
      chromeApi.tabs.query({ windowId }).catch(() => null),
      getCollapsedGroupIds(windowId),
    ]);

    if (!tabs || windowSyncGen.get(windowId) !== gen) return;

    const badgeMap = computeTabBadges(tabs, badgesEnabled, collapsedGroupIds);
    const deliveries = [];

    for (const tab of tabs) {
      if (windowSyncGen.get(windowId) !== gen) return;
      if (!isValidId(tab.id) || tab.discarded || !isInjectableUrl(tab.url)) {
        continue;
      }
      const badge = badgeMap.get(tab.id) ?? null;
      deliveries.push(
        chromeApi.tabs
          .sendMessage(tab.id, { type: 'SYNC_BADGE', badge })
          .catch(() => {})
      );
    }

    await Promise.allSettled(deliveries);
  }

  /**
   * Debounces per-window badge synchronization (60ms) and invalidates older in-flight syncs.
   * @param {number} windowId
   */
  function scheduleWindowSync(windowId) {
    if (!isValidId(windowId)) return;
    clearWindowDebounce(windowId);
    bumpSyncGen(windowId);

    const timer = setTimeout(() => {
      windowSyncTimers.delete(windowId);
      void syncWindow(windowId);
    }, DEBOUNCE_MS);

    windowSyncTimers.set(windowId, timer);
  }

  /**
   * Cancels all pending debounce timers and immediately syncs all normal windows.
   * @returns {Promise<void>}
   */
  async function syncAllWindows() {
    for (const windowId of Array.from(windowSyncTimers.keys())) {
      clearWindowDebounce(windowId);
    }

    const windows = await chromeApi.windows
      .getAll({ windowTypes: ['normal'] })
      .catch(() => []);

    await Promise.allSettled(
      windows
        .filter((win) => win && isValidId(win.id) && win.type === 'normal')
        .map((win) => syncWindow(/** @type {number} */ (win.id)))
    );
  }

  /**
   * Records a tab activation inside a normal window's MRU history (ignoring pinned tabs).
   * @param {number} windowId
   * @param {number} tabId
   * @returns {Promise<void>}
   */
  async function recordWindowTabActivation(windowId, tabId) {
    if (!isValidId(windowId) || !isValidId(tabId)) return;
    const [win, tab] = await Promise.all([
      chromeApi.windows.get(windowId).catch(() => null),
      chromeApi.tabs.get(tabId).catch(() => null),
    ]);
    if (!win || win.type !== 'normal') return;
    if (!tab || tab.pinned || tab.windowId !== windowId) return;

    const mruMap = await readMruMap();
    const key = String(windowId);
    mruMap[key] = pushWindowHistory(mruMap[key], tabId, MRU_MAX_ENTRIES);
    await writeMruMap(mruMap);
  }

  /**
   * Removes a closed or detached tab from a specific window's MRU history.
   * @param {number} windowId
   * @param {number} tabId
   * @returns {Promise<void>}
   */
  async function removeWindowTabFromMru(windowId, tabId) {
    if (!isValidId(windowId) || !isValidId(tabId)) return;
    const mruMap = await readMruMap();
    const key = String(windowId);
    if (!Array.isArray(mruMap[key])) return;
    mruMap[key] = removeTabFromHistory(mruMap[key], tabId);
    await writeMruMap(mruMap);
  }

  /**
   * Deletes an entire window's MRU entry when the window closes.
   * @param {number} windowId
   * @returns {Promise<void>}
   */
  async function deleteWindowFromMru(windowId) {
    if (!isValidId(windowId)) return;
    const mruMap = await readMruMap();
    const key = String(windowId);
    if (!Object.prototype.hasOwnProperty.call(mruMap, key)) return;
    delete mruMap[key];
    await writeMruMap(mruMap);
  }

  /**
   * Swaps `removedTabId` -> `addedTabId` across all stored MRU lists (used by tabs.onReplaced).
   * @param {number} addedTabId
   * @param {number} removedTabId
   * @returns {Promise<void>}
   */
  async function replaceTabAcrossMru(addedTabId, removedTabId) {
    if (!isValidId(removedTabId)) return;
    const mruMap = await readMruMap();
    let changed = false;

    for (const key of Object.keys(mruMap)) {
      const prev = mruMap[key];
      if (!Array.isArray(prev) || !prev.includes(removedTabId)) continue;
      mruMap[key] = isValidId(addedTabId)
        ? replaceTabInHistory(prev, addedTabId, removedTabId, MRU_MAX_ENTRIES)
        : removeTabFromHistory(prev, removedTabId);
      changed = true;
    }

    if (changed) {
      await writeMruMap(mruMap);
    }
  }

  /**
   * Removes a tab ID across all stored MRU lists.
   * @param {number} tabId
   * @returns {Promise<void>}
   */
  async function removeTabAcrossMru(tabId) {
    if (!isValidId(tabId)) return;
    const mruMap = await readMruMap();
    let changed = false;

    for (const key of Object.keys(mruMap)) {
      const prev = mruMap[key];
      if (!Array.isArray(prev) || !prev.includes(tabId)) continue;
      mruMap[key] = removeTabFromHistory(prev, tabId);
      changed = true;
    }

    if (changed) {
      await writeMruMap(mruMap);
    }
  }

  /**
   * Seeds MRU history with the currently active unpinned tab for one or all normal windows.
   * @param {number | null} [targetWindowId=null]
   * @returns {Promise<void>}
   */
  async function seedNormalWindowsMru(targetWindowId = null) {
    const mruMap = await readMruMap();
    let changed = false;

    if (isValidId(targetWindowId)) {
      const win = await chromeApi.windows
        .get(targetWindowId, { populate: true })
        .catch(() => null);
      if (!win || win.type !== 'normal') return;
      const activeTab = win.tabs?.find((t) => t.active && !t.pinned && isValidId(t.id));
      if (activeTab && isValidId(activeTab.id)) {
        const key = String(targetWindowId);
        const existing = mruMap[key];
        if (!Array.isArray(existing) || existing[0] !== activeTab.id) {
          mruMap[key] = pushWindowHistory(existing, activeTab.id, MRU_MAX_ENTRIES);
          changed = true;
        }
      }
    } else {
      const windows = await chromeApi.windows
        .getAll({ populate: true, windowTypes: ['normal'] })
        .catch(() => []);
      for (const win of windows) {
        if (!win || !isValidId(win.id) || win.type !== 'normal') continue;
        const activeTab = win.tabs?.find((t) => t.active && !t.pinned && isValidId(t.id));
        if (!activeTab || !isValidId(activeTab.id)) continue;
        const key = String(win.id);
        const existing = mruMap[key];
        if (!Array.isArray(existing) || existing[0] !== activeTab.id) {
          mruMap[key] = pushWindowHistory(existing, activeTab.id, MRU_MAX_ENTRIES);
          changed = true;
        }
      }
    }

    if (changed) {
      await writeMruMap(mruMap);
    }
  }

  /**
   * Returns the last focused normal window, or null if none exists.
   * @returns {Promise<chrome.windows.Window | null>}
   */
  async function getLastFocusedNormalWindow() {
    try {
      const win = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] });
      if (!win || !isValidId(win.id) || win.type !== 'normal') {
        return null;
      }
      return win;
    } catch {
      return null;
    }
  }

  /**
   * Resolves the target normal window for a command, preferring `preferredWindowId` when valid.
   * @param {number} [preferredWindowId]
   * @returns {Promise<chrome.windows.Window | null>}
   */
  async function resolveCommandWindow(preferredWindowId) {
    if (isValidId(preferredWindowId)) {
      const win = await chromeApi.windows.get(preferredWindowId).catch(() => null);
      if (win && isValidId(win.id)) {
        return win.type === 'normal' ? win : null;
      }
    }
    return getLastFocusedNormalWindow();
  }

  /**
   * Switches to the Nth rightmost unpinned, non-collapsed tab in the target normal window.
   * @param {number} position
   * @param {number} [preferredWindowId]
   * @returns {Promise<void>}
   */
  async function switchToPosition(position, preferredWindowId) {
    const win = await resolveCommandWindow(preferredWindowId);
    if (!win || !isValidId(win.id)) return;

    const [tabs, collapsedGroupIds] = await Promise.all([
      chromeApi.tabs.query({ windowId: win.id }).catch(() => []),
      getCollapsedGroupIds(win.id),
    ]);
    const targetTab = resolveTargetTabForPosition(tabs, position, collapsedGroupIds);
    if (!targetTab || !isValidId(targetTab.id)) return;

    await chromeApi.tabs.update(targetTab.id, { active: true }).catch(() => {});
  }

  /**
   * Switches to the previously active live unpinned, non-collapsed tab in the target normal window.
   * Must be executed inside `enqueueMruTask`.
   * @param {number} [preferredWindowId]
   * @returns {Promise<void>}
   */
  async function toggleLastTab(preferredWindowId) {
    const win = await resolveCommandWindow(preferredWindowId);
    if (!win || !isValidId(win.id)) return;

    const [tabs, collapsedGroupIds] = await Promise.all([
      chromeApi.tabs.query({ windowId: win.id }).catch(() => []),
      getCollapsedGroupIds(win.id),
    ]);
    if (!tabs.length) return;

    const activeTab = tabs.find((t) => t.active && isValidId(t.id));
    const activeTabId = activeTab && isValidId(activeTab.id) ? activeTab.id : -1;

    const liveUnpinnedIds = new Set(
      tabs
        .filter((t) => !t.pinned && isValidId(t.id))
        .map((t) => /** @type {number} */ (t.id))
    );
    const eligibleTargetIds = new Set(
      tabs
        .filter(
          (t) =>
            !t.pinned &&
            !isTabInCollapsedGroup(t, collapsedGroupIds) &&
            isValidId(t.id)
        )
        .map((t) => /** @type {number} */ (t.id))
    );

    const mruMap = await readMruMap();
    const key = String(win.id);
    const rawHistory = Array.isArray(mruMap[key]) ? mruMap[key] : [];
    let history = rawHistory.filter((id) => isValidId(id) && liveUnpinnedIds.has(id));
    let changed = history.length !== rawHistory.length;

    while (history.length > 0) {
      const candidateId = pickLastActiveTab(history, activeTabId, eligibleTargetIds);
      if (!isValidId(candidateId)) break;

      try {
        await chromeApi.tabs.update(candidateId, { active: true });
        if (changed) {
          mruMap[key] = history;
          await writeMruMap(mruMap);
        }
        return;
      } catch {
        history = removeTabFromHistory(history, candidateId);
        changed = true;
      }
    }

    if (changed) {
      mruMap[key] = history;
      await writeMruMap(mruMap);
    }
  }

  /**
   * Executes a shortcut command (`switch-tab-1`..`9` or `toggle-last-tab`).
   * @param {string} command
   * @param {number} [preferredWindowId]
   * @returns {Promise<boolean>}
   */
  async function executeCommand(command, preferredWindowId) {
    if (command === 'toggle-last-tab') {
      await enqueueMruTask(() => toggleLastTab(preferredWindowId));
      return true;
    }

    const match = /^switch-tab-([1-9])$/.exec(command);
    if (match) {
      const position = Number(match[1]);
      await switchToPosition(position, preferredWindowId);
      return true;
    }

    return false;
  }

  /**
   * Injects `content.js` into existing non-discarded HTTP/HTTPS tabs in normal windows
   * (excluding Chrome Web Store URLs) across all frames.
   * @returns {Promise<void>}
   */
  async function injectContentScriptIntoExistingTabs() {
    const windows = await chromeApi.windows
      .getAll({ populate: true, windowTypes: ['normal'] })
      .catch(() => []);
    const targets = [];

    for (const win of windows) {
      if (!win || win.type !== 'normal' || !Array.isArray(win.tabs)) continue;
      for (const tab of win.tabs) {
        if (tab && isValidId(tab.id) && !tab.discarded && isInjectableUrl(tab.url)) {
          targets.push(tab);
        }
      }
    }

    await Promise.allSettled(
      targets.map(async (tab) => {
        try {
          await chromeApi.scripting.executeScript({
            target: { tabId: /** @type {number} */ (tab.id), allFrames: true },
            files: ['content.js'],
          });
        } catch {
          // Ignore tabs that transition to restricted/discarded states mid-flight
        }
      })
    );
  }

  /**
   * Synchronously registers all Chrome MV3 event listeners at top level.
   */
  function register() {
    if (registered) return;
    registered = true;

    chromeApi.runtime.onInstalled.addListener(() => {
      void (async () => {
        await enqueueMruTask(() => seedNormalWindowsMru());
        await injectContentScriptIntoExistingTabs();
        await syncAllWindows();
      })();
    });

    chromeApi.runtime.onStartup.addListener(() => {
      void enqueueMruTask(() => seedNormalWindowsMru());
      void syncAllWindows();
    });

    chromeApi.tabs.onCreated.addListener((tab) => {
      if (!tab || !isValidId(tab.windowId)) return;
      scheduleWindowSync(tab.windowId);
      if (tab.active && !tab.pinned && isValidId(tab.id)) {
        void enqueueMruTask(() =>
          recordWindowTabActivation(tab.windowId, /** @type {number} */ (tab.id))
        );
      }
    });

    chromeApi.tabs.onRemoved.addListener((tabId, removeInfo) => {
      if (removeInfo?.isWindowClosing) return;
      if (!isValidId(removeInfo?.windowId)) return;
      scheduleWindowSync(removeInfo.windowId);
      if (isValidId(tabId)) {
        void enqueueMruTask(() => removeWindowTabFromMru(removeInfo.windowId, tabId));
      }
    });

    chromeApi.tabs.onMoved.addListener((_tabId, moveInfo) => {
      if (!isValidId(moveInfo?.windowId)) return;
      scheduleWindowSync(moveInfo.windowId);
    });

    chromeApi.tabs.onAttached.addListener((tabId, attachInfo) => {
      if (!isValidId(attachInfo?.newWindowId)) return;
      scheduleWindowSync(attachInfo.newWindowId);
      if (isValidId(tabId)) {
        void enqueueMruTask(async () => {
          const tab = await chromeApi.tabs.get(tabId).catch(() => null);
          if (tab && tab.active && !tab.pinned && tab.windowId === attachInfo.newWindowId) {
            await recordWindowTabActivation(attachInfo.newWindowId, tabId);
          }
        });
      }
    });

    chromeApi.tabs.onDetached.addListener((tabId, detachInfo) => {
      if (!isValidId(detachInfo?.oldWindowId)) return;
      scheduleWindowSync(detachInfo.oldWindowId);
      if (isValidId(tabId)) {
        void enqueueMruTask(() => removeWindowTabFromMru(detachInfo.oldWindowId, tabId));
      }
    });

    chromeApi.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
      void enqueueMruTask(async () => {
        const addedTab = isValidId(addedTabId)
          ? await chromeApi.tabs.get(addedTabId).catch(() => null)
          : null;

        if (addedTab && !addedTab.pinned) {
          await replaceTabAcrossMru(addedTabId, removedTabId);
          if (isValidId(addedTab.windowId)) {
            if (addedTab.active) {
              await recordWindowTabActivation(addedTab.windowId, addedTabId);
            }
            scheduleWindowSync(addedTab.windowId);
          }
        } else {
          if (isValidId(removedTabId)) {
            await removeTabAcrossMru(removedTabId);
          }
          if (addedTab && isValidId(addedTab.windowId)) {
            scheduleWindowSync(addedTab.windowId);
          }
        }
      });
    });

    chromeApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (!tab || !isValidId(tab.windowId)) return;
      if (changeInfo.pinned === true && isValidId(tabId)) {
        void enqueueMruTask(() => removeWindowTabFromMru(tab.windowId, tabId));
      } else if (changeInfo.pinned === false && tab.active && isValidId(tabId)) {
        void enqueueMruTask(() => recordWindowTabActivation(tab.windowId, tabId));
      }

      const shouldSync =
        changeInfo.status === 'complete' ||
        changeInfo.pinned !== undefined ||
        changeInfo.discarded === false ||
        changeInfo.url !== undefined;
      if (!shouldSync) return;
      scheduleWindowSync(tab.windowId);
    });

    chromeApi.tabs.onActivated.addListener((activeInfo) => {
      if (!activeInfo || !isValidId(activeInfo.windowId) || !isValidId(activeInfo.tabId)) return;
      void enqueueMruTask(() => recordWindowTabActivation(activeInfo.windowId, activeInfo.tabId));
    });

    chromeApi.tabGroups?.onUpdated?.addListener((group) => {
      if (group && isValidId(group.windowId)) {
        scheduleWindowSync(group.windowId);
      }
    });

    chromeApi.tabGroups?.onRemoved?.addListener((group) => {
      if (group && isValidId(group.windowId)) {
        scheduleWindowSync(group.windowId);
      }
    });

    chromeApi.windows.onCreated.addListener((win) => {
      if (!win || !isValidId(win.id) || win.type !== 'normal') return;
      const windowId = win.id;
      void enqueueMruTask(() => seedNormalWindowsMru(windowId));
      scheduleWindowSync(windowId);
    });

    chromeApi.windows.onRemoved.addListener((windowId) => {
      if (!isValidId(windowId)) return;
      clearWindowDebounce(windowId);
      windowSyncGen.delete(windowId);
      void enqueueMruTask(() => deleteWindowFromMru(windowId));
    });

    chromeApi.commands.onCommand.addListener((command) => {
      void executeCommand(command);
    });

    chromeApi.storage.onChanged.addListener((changes, areaName) => {
      if (
        areaName === 'local' &&
        Object.prototype.hasOwnProperty.call(changes, BADGES_ENABLED_KEY)
      ) {
        void syncAllWindows();
      }
    });

    chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === 'GET_MY_BADGE') {
        void (async () => {
          let responded = false;
          try {
            const tab = sender?.tab;
            const unboundPromise = getUnboundFallbackCommands();
            if (!tab || !isValidId(tab.id) || !isValidId(tab.windowId) || tab.pinned) {
              const unboundCommands = await unboundPromise;
              responded = true;
              sendResponse({ badge: null, unboundCommands });
              return;
            }

            const win = await chromeApi.windows.get(tab.windowId).catch(() => null);
            if (!win || win.type !== 'normal') {
              const unboundCommands = await unboundPromise;
              responded = true;
              sendResponse({ badge: null, unboundCommands });
              return;
            }

            const [badgesEnabled, tabs, collapsedGroupIds, unboundCommands] = await Promise.all([
              getBadgesEnabled(),
              chromeApi.tabs.query({ windowId: tab.windowId }).catch(() => null),
              getCollapsedGroupIds(tab.windowId),
              unboundPromise,
            ]);

            const badge = tabs
              ? (computeTabBadges(tabs, badgesEnabled, collapsedGroupIds).get(tab.id) ?? null)
              : null;
            responded = true;
            sendResponse({ badge, unboundCommands });
          } catch {
            if (!responded) {
              responded = true;
              sendResponse({ badge: null, unboundCommands: [] });
            }
          } finally {
            if (!responded) {
              sendResponse({ badge: null, unboundCommands: [] });
            }
          }
        })();
        return true;
      }

      if (message?.type === 'GET_UNBOUND_COMMANDS') {
        void (async () => {
          let responded = false;
          try {
            const commands = await getUnboundFallbackCommands();
            responded = true;
            sendResponse({ commands });
          } catch {
            if (!responded) {
              responded = true;
              sendResponse({ commands: [] });
            }
          } finally {
            if (!responded) {
              sendResponse({ commands: [] });
            }
          }
        })();
        return true;
      }

      if (message?.type === 'SYNC_ALL') {
        if (sender?.tab) {
          sendResponse({ ok: false });
          return false;
        }
        void (async () => {
          let ok = false;
          try {
            await syncAllWindows();
            ok = true;
          } catch {
            ok = false;
          } finally {
            sendResponse({ ok });
          }
        })();
        return true;
      }

      if (message?.type === 'FALLBACK_COMMAND') {
        void (async () => {
          let responded = false;
          try {
            const tab = sender?.tab;
            const senderUrl = sender?.url || tab?.url;
            if (
              !tab ||
              tab.active !== true ||
              !isValidId(tab.id) ||
              !isValidId(tab.windowId) ||
              !isInjectableUrl(senderUrl)
            ) {
              responded = true;
              sendResponse({ handled: false });
              return;
            }

            const command = typeof message.command === 'string' ? message.command : '';
            if (!FALLBACK_ALLOWED_COMMANDS.has(command)) {
              responded = true;
              sendResponse({ handled: false });
              return;
            }

            const commands = (await chromeApi.commands?.getAll().catch(() => [])) ?? [];
            const cmdInfo = commands.find((c) => c?.name === command);
            if (typeof cmdInfo?.shortcut === 'string' && cmdInfo.shortcut.trim().length > 0) {
              responded = true;
              sendResponse({ handled: false });
              return;
            }

            const handled = await executeCommand(command, tab.windowId);
            responded = true;
            sendResponse({ handled });
          } catch {
            if (!responded) {
              responded = true;
              sendResponse({ handled: false });
            }
          } finally {
            if (!responded) {
              sendResponse({ handled: false });
            }
          }
        })();
        return true;
      }

      return false;
    });
  }

  return {
    register,
    syncWindow,
    syncAllWindows,
    scheduleWindowSync,
    executeCommand,
    getUnboundFallbackCommands,
    enqueueMruTask,
    injectContentScriptIntoExistingTabs,
  };
}

// ---------------------------------------------------------------------------
// Chrome MV3 Service Worker Bootstrap
// ---------------------------------------------------------------------------

const hasChromeRuntime =
  typeof chrome !== 'undefined' &&
  Boolean(chrome?.runtime?.id) &&
  Boolean(chrome?.tabs) &&
  Boolean(chrome?.storage) &&
  Boolean(chrome?.commands) &&
  Boolean(chrome?.windows) &&
  Boolean(chrome?.scripting);

if (hasChromeRuntime) {
  createBackgroundController(chrome).register();
}
