import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  computeTabBadges,
  resolveTargetTabForPosition,
  pushWindowHistory,
  removeTabFromHistory,
  replaceTabInHistory,
  pickLastActiveTab,
  isInjectableUrl,
  createBackgroundController,
} from '../src/background.js';

import {
  SHORTCUTS_URL,
  summarizeCommandStatuses,
  findExistingShortcutsTab,
  formatTabNotice,
  initPopup,
} from '../src/popup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, '../src');

/**
 * Loads `src/content.js` inside an isolated `node:vm` context as a classic script.
 */
async function loadContentScriptInVm({ htmlDocCheck = true } = {}) {
  const source = await fs.readFile(path.join(SRC_DIR, 'content.js'), 'utf8');

  class FakeHTMLDocument {}
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observations = [];
      this.disconnectCount = 0;
      this.takeRecordsCount = 0;
    }
    observe(target, options) {
      this.observations.push({ target, options });
    }
    disconnect() {
      this.disconnectCount += 1;
    }
    takeRecords() {
      this.takeRecordsCount += 1;
      return [];
    }
  }

  const context = {
    globalThis: null,
    HTMLDocument: htmlDocCheck ? FakeHTMLDocument : undefined,
    MutationObserver: FakeMutationObserver,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    chrome: undefined,
  };
  context.globalThis = context;
  vm.createContext(context);

  // Executing via vm.Script ensures classic-script compatibility (no import/export).
  const script = new vm.Script(source, { filename: 'src/content.js' });
  script.runInContext(context);

  return {
    exports: context.__rtsContentExports,
    FakeHTMLDocument,
    FakeMutationObserver,
    context,
  };
}

/**
 * Creates a lightweight fake DOM Document & EventTarget window for testing `content.js`.
 */
function createFakeDom({
  FakeHTMLDocument,
  title = 'Initial Title',
  namespaceURI = 'http://www.w3.org/1999/xhtml',
  isHtmlInstance = true,
  hasHead = true,
  hasTitleEl = true,
  prerendering = false,
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();

  let titleEl = hasHead && hasTitleEl ? { tagName: 'TITLE' } : null;
  let headEl = hasHead
    ? {
        tagName: 'HEAD',
        querySelector(selector) {
          return selector === 'title' ? titleEl : null;
        },
      }
    : null;

  const baseProto = isHtmlInstance && FakeHTMLDocument ? FakeHTMLDocument.prototype : Object.prototype;
  const doc = Object.create(baseProto);

  let currentTitle = title;
  Object.defineProperty(doc, 'title', {
    get() {
      return currentTitle;
    },
    set(val) {
      currentTitle = String(val);
      // Browser inserts <title> inside <head> on first write if <head> exists without one.
      if (headEl && !titleEl) {
        titleEl = { tagName: 'TITLE' };
      }
    },
    enumerable: true,
    configurable: true,
  });

  Object.defineProperty(doc, 'head', {
    get() {
      return headEl;
    },
    set(val) {
      headEl = val;
    },
    enumerable: true,
    configurable: true,
  });

  doc.documentElement = { namespaceURI };
  doc.prerendering = prerendering;
  doc.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  doc.removeEventListener = (type, fn) => {
    docListeners.get(type)?.delete(fn);
  };
  doc.dispatch = (type, event = {}) => {
    for (const fn of Array.from(docListeners.get(type) ?? [])) {
      if (type === 'prerenderingchange') {
        docListeners.get(type)?.delete(fn);
      }
      fn(event);
    }
  };

  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of Array.from(winListeners.get(type) ?? [])) {
        fn(event);
      }
    },
    listenerCount(type) {
      return winListeners.get(type)?.size ?? 0;
    },
  };

  return {
    doc,
    win,
    setHead(newHead, newTitleEl) {
      headEl = newHead;
      titleEl = newTitleEl;
    },
    setTitleEl(newTitleEl) {
      titleEl = newTitleEl;
    },
    getTitleEl() {
      return titleEl;
    },
  };
}

/**
 * Creates a fake Chrome Event hub (`addListener`, `removeListener`, `emit`).
 */
function createEventHub() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      const results = [];
      for (const fn of Array.from(listeners)) {
        results.push(fn(...args));
      }
      return results;
    },
    count() {
      return listeners.size;
    },
  };
}

/**
 * Creates a stub `chrome` API object for testing `createBackgroundController`.
 */
function createStubChrome({
  windows = [{ id: 1, type: 'normal', focused: true, tabs: [] }],
  tabs = [],
  tabGroups = [],
  commands = [],
  badgesEnabled = true,
  mru = {},
} = {}) {
  const localData = { badgesEnabled };
  const sessionData = { windowTabMru: { ...mru } };

  const sentMessages = [];
  const executedScripts = [];
  const updatedTabs = [];

  const events = {
    onInstalled: createEventHub(),
    onStartup: createEventHub(),
    onMessage: createEventHub(),
    tabCreated: createEventHub(),
    tabRemoved: createEventHub(),
    tabMoved: createEventHub(),
    tabAttached: createEventHub(),
    tabDetached: createEventHub(),
    tabReplaced: createEventHub(),
    tabUpdated: createEventHub(),
    tabActivated: createEventHub(),
    groupUpdated: createEventHub(),
    groupRemoved: createEventHub(),
    windowCreated: createEventHub(),
    windowRemoved: createEventHub(),
    command: createEventHub(),
    storageChanged: createEventHub(),
  };

  let tabsQueryImpl = async (queryInfo = {}) => {
    let result = tabs.slice();
    if (typeof queryInfo.windowId === 'number') {
      result = result.filter((t) => t.windowId === queryInfo.windowId);
    }
    if (queryInfo.active) {
      result = result.filter((t) => t.active);
    }
    return result;
  };

  let tabUpdateImpl = async (tabId, props) => {
    updatedTabs.push({ tabId, props });
    const target = tabs.find((t) => t.id === tabId);
    if (!target) {
      throw new Error(`No tab with id ${tabId}`);
    }
    if (props.active) {
      for (const t of tabs) {
        if (t.windowId === target.windowId) {
          t.active = t.id === tabId;
        }
      }
    }
    return target;
  };

  const chromeApi = {
    runtime: {
      id: 'test-ext-id',
      onInstalled: events.onInstalled,
      onStartup: events.onStartup,
      onMessage: events.onMessage,
    },
    windows: {
      onCreated: events.windowCreated,
      onRemoved: events.windowRemoved,
      async get(windowId, opts) {
        const win = windows.find((w) => w.id === windowId);
        if (!win) throw new Error(`No window ${windowId}`);
        if (opts?.populate) {
          return { ...win, tabs: tabs.filter((t) => t.windowId === windowId) };
        }
        return { ...win };
      },
      async getAll(opts = {}) {
        let res = windows.slice();
        if (Array.isArray(opts.windowTypes)) {
          res = res.filter((w) => opts.windowTypes.includes(w.type));
        }
        if (opts.populate) {
          res = res.map((w) => ({
            ...w,
            tabs: tabs.filter((t) => t.windowId === w.id),
          }));
        }
        return res;
      },
      async getLastFocused(opts = {}) {
        let res = windows.slice();
        if (Array.isArray(opts.windowTypes)) {
          res = res.filter((w) => opts.windowTypes.includes(w.type));
        }
        const focused = res.find((w) => w.focused) || res[0];
        if (!focused) throw new Error('No matching window');
        return { ...focused };
      },
    },
    tabs: {
      onCreated: events.tabCreated,
      onRemoved: events.tabRemoved,
      onMoved: events.tabMoved,
      onAttached: events.tabAttached,
      onDetached: events.tabDetached,
      onReplaced: events.tabReplaced,
      onUpdated: events.tabUpdated,
      onActivated: events.tabActivated,
      async get(tabId) {
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error(`No tab ${tabId}`);
        return { ...tab };
      },
      query(queryInfo) {
        return tabsQueryImpl(queryInfo);
      },
      update(tabId, props) {
        return tabUpdateImpl(tabId, props);
      },
      async sendMessage(tabId, message) {
        sentMessages.push({ tabId, message });
        return { ok: true };
      },
    },
    tabGroups: {
      onUpdated: events.groupUpdated,
      onRemoved: events.groupRemoved,
      async query(queryInfo = {}) {
        let res = tabGroups.slice();
        if (typeof queryInfo.windowId === 'number') {
          res = res.filter((g) => g.windowId === queryInfo.windowId);
        }
        return res;
      },
    },
    commands: {
      onCommand: events.command,
      async getAll() {
        return commands.map((c) => ({ ...c }));
      },
    },
    scripting: {
      async executeScript(injection) {
        executedScripts.push(injection);
        return [];
      },
    },
    storage: {
      onChanged: events.storageChanged,
      local: {
        async get(defaults) {
          return { ...defaults, ...localData };
        },
        async set(values) {
          Object.assign(localData, values);
        },
      },
      session: {
        async get(defaults) {
          return { ...defaults, ...structuredClone(sessionData) };
        },
        async set(values) {
          Object.assign(sessionData, structuredClone(values));
        },
      },
    },
  };

  return {
    chromeApi,
    events,
    sentMessages,
    executedScripts,
    updatedTabs,
    sessionData,
    localData,
    setTabsQueryImpl(fn) {
      tabsQueryImpl = fn;
    },
    setTabUpdateImpl(fn) {
      tabUpdateImpl = fn;
    },
    setCommands(next) {
      commands.splice(0, commands.length, ...next);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. background.js: Right-to-Left Badge Calculation, Groups & Tab Resolution
// ---------------------------------------------------------------------------

test('computeTabBadges handles 0, 1, 5, 9, and 15 tabs right-to-left', () => {
  assert.deepEqual(Array.from(computeTabBadges([]).entries()), []);

  assert.deepEqual(
    Array.from(computeTabBadges([{ id: 10, index: 0, pinned: false }]).entries()),
    [[10, 1]]
  );

  const fiveTabs = [1, 2, 3, 4, 5].map((id, index) => ({ id, index, pinned: false }));
  assert.deepEqual(
    Array.from(computeTabBadges(fiveTabs).entries()),
    [
      [1, 5],
      [2, 4],
      [3, 3],
      [4, 2],
      [5, 1],
    ]
  );

  const nineTabs = Array.from({ length: 9 }, (_, i) => ({
    id: 100 + i,
    index: i,
    pinned: false,
  }));
  assert.deepEqual(
    Array.from(computeTabBadges(nineTabs).entries()),
    nineTabs.map((t, i) => [t.id, 9 - i])
  );

  const fifteenTabs = Array.from({ length: 15 }, (_, i) => ({
    id: 200 + i,
    index: i,
    pinned: false,
  }));
  const fifteenBadges = computeTabBadges(fifteenTabs);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(fifteenBadges.get(200 + i), null);
  }
  for (let i = 6; i < 15; i += 1) {
    assert.equal(fifteenBadges.get(200 + i), 15 - i);
  }
});

test('computeTabBadges & resolveTargetTabForPosition exclude pinned and collapsed-group tabs', () => {
  const mixedTabs = [
    { id: 40, index: 4, pinned: false, groupId: -1 },
    { id: 10, index: 0, pinned: true, groupId: -1 },
    { id: 30, index: 2, pinned: false, groupId: 7 }, // expanded group 7
    { id: 20, index: 1, pinned: true, groupId: -1 },
    { id: 50, index: 3, pinned: false, groupId: 9 }, // collapsed group 9
    { id: 60, index: 5, pinned: false, groupId: 9 }, // collapsed group 9
  ];
  const collapsedGroupIds = new Set([9]);

  const badges = computeTabBadges(mixedTabs, true, collapsedGroupIds);
  assert.equal(badges.get(10), null);
  assert.equal(badges.get(20), null);
  assert.equal(badges.get(50), null);
  assert.equal(badges.get(60), null);
  // Remaining active unpinned non-collapsed tabs: index 2 (id 30) -> [2], index 4 (id 40) -> [1]
  assert.equal(badges.get(30), 2);
  assert.equal(badges.get(40), 1);

  assert.equal(resolveTargetTabForPosition(mixedTabs, 1, collapsedGroupIds)?.id, 40);
  assert.equal(resolveTargetTabForPosition(mixedTabs, 2, collapsedGroupIds)?.id, 30);
  assert.equal(resolveTargetTabForPosition(mixedTabs, 3, collapsedGroupIds), null);
  assert.equal(resolveTargetTabForPosition(mixedTabs, 0, collapsedGroupIds), null);
  assert.equal(resolveTargetTabForPosition(mixedTabs, -1, collapsedGroupIds), null);
  assert.equal(resolveTargetTabForPosition(mixedTabs, 10, collapsedGroupIds), null);
  assert.equal(resolveTargetTabForPosition(mixedTabs, 1.5, collapsedGroupIds), null);

  const disabledBadges = computeTabBadges(mixedTabs, false, collapsedGroupIds);
  for (const tab of mixedTabs) {
    assert.equal(disabledBadges.get(tab.id), null);
  }
});

// ---------------------------------------------------------------------------
// 2. background.js: Per-Window MRU History & Alt+0 Toggle Helpers
// ---------------------------------------------------------------------------

test('MRU history supports A <-> B bounce, closed-tab fallback, cap 50, and TAB_ID_NONE', () => {
  const TAB_ID_NONE = -1;

  let history = [];
  history = pushWindowHistory(history, TAB_ID_NONE);
  assert.deepEqual(history, []);

  history = pushWindowHistory(history, 101);
  history = pushWindowHistory(history, 102);
  history = pushWindowHistory(history, 103);
  assert.deepEqual(history, [103, 102, 101]);

  assert.equal(pickLastActiveTab(history, 103), 102);
  history = pushWindowHistory(history, 102);
  assert.deepEqual(history, [102, 103, 101]);
  assert.equal(pickLastActiveTab(history, 102), 103);

  history = removeTabFromHistory(history, 103);
  assert.deepEqual(history, [102, 101]);
  assert.equal(pickLastActiveTab(history, 102), 101);

  const liveUnpinned = new Set([101, 102]);
  assert.equal(pickLastActiveTab([104, 102, 101], 999, liveUnpinned), 102);

  let longHistory = [];
  for (let id = 1; id <= 55; id += 1) {
    longHistory = pushWindowHistory(longHistory, id);
  }
  assert.equal(longHistory.length, 50);
  assert.equal(longHistory[0], 55);
  assert.equal(longHistory[49], 6);
});

test('replaceTabInHistory swaps prerendered/replaced tab IDs cleanly', () => {
  assert.deepEqual(replaceTabInHistory([20, 10, 5], 30, 10), [20, 30, 5]);
  assert.deepEqual(replaceTabInHistory([20, 10, 5], 20, 10), [20, 5]);
});

test('isInjectableUrl permits standard HTTP/HTTPS and blocks internal & Web Store URLs', () => {
  assert.equal(isInjectableUrl('https://example.com/page'), true);
  assert.equal(isInjectableUrl('http://localhost:3000/test'), true);

  assert.equal(isInjectableUrl('chrome://extensions'), false);
  assert.equal(isInjectableUrl('chrome-extension://abcdefghijklmnop/popup.html'), false);
  assert.equal(isInjectableUrl('https://chromewebstore.google.com/detail/xyz'), false);
  assert.equal(isInjectableUrl('https://chrome.google.com/webstore/detail/xyz'), false);
  assert.equal(isInjectableUrl('file:///C:/temp/test.html'), false);
  assert.equal(isInjectableUrl('about:blank'), false);
  assert.equal(isInjectableUrl(''), false);
  assert.equal(isInjectableUrl(null), false);
});

// ---------------------------------------------------------------------------
// 3. background.js: MV3 Service Worker Runtime Controller Tests
// ---------------------------------------------------------------------------

test('createBackgroundController: syncWindow syncGen supersession prevents stale overwrites (await + per-tab loop)', async () => {
  const tabs = [
    { id: 10, windowId: 1, index: 0, pinned: false, groupId: -1, url: 'https://a.test' },
    { id: 11, windowId: 1, index: 1, pinned: false, groupId: 5, url: 'https://b.test' },
  ];
  const stub = createStubChrome({
    tabs,
    tabGroups: [{ id: 5, windowId: 1, collapsed: true }],
  });

  let releaseFirstQuery;
  let markFirstQueryStarted;
  const firstQueryStarted = new Promise((resolve) => {
    markFirstQueryStarted = resolve;
  });
  let queryCount = 0;
  stub.setTabsQueryImpl(() => {
    queryCount += 1;
    if (queryCount === 1) {
      markFirstQueryStarted();
      return new Promise((resolve) => {
        releaseFirstQuery = () => resolve([{ id: 99, windowId: 1, index: 0, url: 'https://stale.test' }]);
      });
    }
    return Promise.resolve(tabs);
  });

  const controller = createBackgroundController(stub.chromeApi);

  const firstSync = controller.syncWindow(1);
  // Wait until the first sync is suspended inside tabs.query before starting a newer sync
  await firstQueryStarted;
  const secondSync = controller.syncWindow(1);
  await secondSync;

  // Release the stale first query: its syncGen is outdated so it must send 0 messages
  releaseFirstQuery();
  await firstSync;

  assert.deepEqual(stub.sentMessages, [
    { tabId: 10, message: { type: 'SYNC_BADGE', badge: 1 } },
    { tabId: 11, message: { type: 'SYNC_BADGE', badge: null } },
  ]);

  // Per-tab loop re-check: if syncGen is bumped mid-loop, remaining tabs are skipped
  const loopTabs = [
    { id: 20, windowId: 1, index: 0, pinned: false, groupId: -1, url: 'https://c.test' },
    { id: 21, windowId: 1, index: 1, pinned: false, groupId: -1, url: 'https://d.test' },
  ];
  stub.sentMessages.length = 0;
  stub.setTabsQueryImpl(async () => loopTabs);
  const origSendMessage = stub.chromeApi.tabs.sendMessage;
  let triggeredBump = false;
  stub.chromeApi.tabs.sendMessage = (tabId, message) => {
    const p = origSendMessage(tabId, message);
    if (!triggeredBump) {
      triggeredBump = true;
      // Synchronously bumping syncGen mid-loop aborts remaining iterations before sendMessage
      controller.scheduleWindowSync(1);
    }
    return p;
  };
  const origSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (fn) => {
    timers.push(fn);
    return timers.length;
  };
  try {
    await controller.syncWindow(1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    stub.chromeApi.tabs.sendMessage = origSendMessage;
  }
  assert.deepEqual(stub.sentMessages, [
    { tabId: 20, message: { type: 'SYNC_BADGE', badge: 2 } },
  ]);
});

test('createBackgroundController: enqueueMruTask serializes work and toggleLastTab prunes dead/pinned tabs & skips collapsed groups', async () => {
  const tabs = [
    { id: 1, windowId: 1, index: 0, active: false, pinned: false, groupId: 8 }, // collapsed group
    { id: 2, windowId: 1, index: 1, active: false, pinned: false, groupId: -1 },
    { id: 3, windowId: 1, index: 2, active: true, pinned: false, groupId: -1 },
    { id: 4, windowId: 1, index: 3, active: false, pinned: true, groupId: -1 }, // pinned
  ];
  const stub = createStubChrome({
    tabs,
    tabGroups: [{ id: 8, windowId: 1, collapsed: true }],
    mru: { 1: [3, 999, 4, 1, 2] }, // 999 is closed/dead, 4 is pinned, 1 is collapsed
  });

  const controller = createBackgroundController(stub.chromeApi);

  // Verify enqueueMruTask runs tasks strictly in FIFO sequence without interleaving
  const order = [];
  let releaseFirst;
  const p1 = controller.enqueueMruTask(async () => {
    order.push('start-1');
    await new Promise((resolve) => {
      releaseFirst = resolve;
    });
    order.push('end-1');
  });
  const p2 = controller.enqueueMruTask(async () => {
    order.push('run-2');
  });
  await Promise.resolve();
  assert.deepEqual(order, ['start-1']);
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['start-1', 'end-1', 'run-2']);

  // Also test runtime catch-pruning when a live-looking ID fails tabs.update
  let firstUpdate = true;
  stub.setTabUpdateImpl(async (tabId, props) => {
    if (firstUpdate && tabId === 2) {
      firstUpdate = false;
      throw new Error('Tab closed mid-flight');
    }
    stub.updatedTabs.push({ tabId, props });
    return { id: tabId, ...props };
  });

  // First attempt prunes dead (999) & pinned (4), skips collapsed (1), fails on 2 & prunes 2 -> leaves [3, 1]
  await controller.executeCommand('toggle-last-tab', 1);
  assert.deepEqual(stub.sessionData.windowTabMru['1'], [3, 1]);

  // Reset MRU with [3, 1 (collapsed), 2 (live)] and allow update to succeed on 2
  stub.sessionData.windowTabMru['1'] = [3, 1, 2];
  await controller.executeCommand('toggle-last-tab', 1);
  assert.equal(stub.updatedTabs.at(-1)?.tabId, 2);
  assert.deepEqual(stub.sessionData.windowTabMru['1'], [3, 1, 2]);
});

test('createBackgroundController: tabs.onUpdated filter, isWindowClosing guard, and onInstalled injection', async () => {
  const tabs = [
    { id: 10, windowId: 1, index: 0, active: true, pinned: false, discarded: false, url: 'https://a.test' },
    { id: 11, windowId: 1, index: 1, active: false, pinned: false, discarded: true, url: 'https://b.test' },
    { id: 12, windowId: 1, index: 2, active: false, pinned: false, discarded: false, url: 'chrome://settings' },
    { id: 20, windowId: 2, index: 0, active: true, pinned: false, discarded: false, url: 'https://popup.test' },
  ];
  const stub = createStubChrome({
    windows: [
      { id: 1, type: 'normal', focused: true },
      { id: 2, type: 'popup', focused: false },
    ],
    tabs,
    mru: { 1: [10] },
  });

  const controller = createBackgroundController(stub.chromeApi);
  controller.register();

  // onInstalled listener seeds active tab, injects normal-window non-discarded tabs with allFrames: true, and syncs
  stub.events.onInstalled.emit({ reason: 'install' });
  await controller.enqueueMruTask(async () => {});
  assert.deepEqual(stub.sessionData.windowTabMru['1'], [10]);
  assert.deepEqual(stub.executedScripts, [
    { target: { tabId: 10, allFrames: true }, files: ['content.js'] },
  ]);

  // onRemoved with isWindowClosing: true returns early without touching MRU
  stub.events.tabRemoved.emit(10, { windowId: 1, isWindowClosing: true });
  await controller.enqueueMruTask(async () => {});
  assert.deepEqual(stub.sessionData.windowTabMru['1'], [10]);

  // onRemoved with isWindowClosing: false removes tab from MRU
  stub.events.tabRemoved.emit(10, { windowId: 1, isWindowClosing: false });
  await controller.enqueueMruTask(async () => {});
  assert.deepEqual(stub.sessionData.windowTabMru['1'], []);

  // windows.onRemoved deletes window MRU entry
  stub.events.windowRemoved.emit(1);
  await controller.enqueueMruTask(async () => {});
  assert.equal(stub.sessionData.windowTabMru['1'], undefined);

  // tabs.onUpdated ignores title-only changes; pinning/complete/url/discarded=false and tabGroups events schedule sync
  stub.sessionData.windowTabMru['1'] = [10, 11];
  let syncCalls = 0;
  const origSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  globalThis.setTimeout = (fn, ms) => {
    syncCalls += 1;
    scheduled.push({ fn, ms });
    return syncCalls;
  };
  try {
    stub.events.tabUpdated.emit(10, { title: 'New Title' }, tabs[0]);
    assert.equal(scheduled.length, 0);

    stub.events.tabUpdated.emit(10, { pinned: true }, { ...tabs[0], pinned: true });
    assert.equal(scheduled.length, 1);

    stub.events.tabUpdated.emit(10, { status: 'complete' }, tabs[0]);
    stub.events.tabUpdated.emit(11, { discarded: false }, { ...tabs[1], discarded: false });
    stub.events.tabUpdated.emit(10, { url: 'https://a.test/2' }, tabs[0]);
    stub.events.groupUpdated.emit({ id: 5, windowId: 1, collapsed: true });
    stub.events.groupRemoved.emit({ id: 5, windowId: 1 });
    assert.equal(scheduled.length, 6);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
  await controller.enqueueMruTask(async () => {});
  assert.deepEqual(stub.sessionData.windowTabMru['1'], [11]);
});

test('createBackgroundController: GET_MY_BADGE, GET_UNBOUND_COMMANDS, FALLBACK_COMMAND (Alt+1..9/0) & SYNC_ALL', async () => {
  const tabs = [
    { id: 10, windowId: 1, index: 0, active: false, pinned: false, groupId: -1, url: 'https://one.test' },
    { id: 11, windowId: 1, index: 1, active: true, pinned: false, groupId: -1, url: 'https://two.test' },
    { id: 12, windowId: 1, index: 2, active: false, pinned: true, groupId: -1, url: 'https://pin.test' },
    { id: 13, windowId: 1, index: 3, active: false, pinned: false, groupId: 7, url: 'https://grp.test' },
    { id: 20, windowId: 2, index: 0, active: true, pinned: false, groupId: -1, url: 'https://popup.test' },
  ];
  const stub = createStubChrome({
    windows: [
      { id: 1, type: 'normal', focused: true },
      { id: 2, type: 'popup', focused: false },
    ],
    tabs,
    tabGroups: [{ id: 7, windowId: 1, collapsed: true }],
    mru: { 1: [11, 10] },
    commands: [
      { name: 'switch-tab-1', shortcut: 'Alt+1' },
      { name: 'switch-tab-2', shortcut: '' },
      { name: 'switch-tab-5', shortcut: '' },
      { name: 'switch-tab-9', shortcut: '' },
      { name: 'toggle-last-tab', shortcut: '' },
    ],
  });

  const controller = createBackgroundController(stub.chromeApi);
  controller.register();

  const sendRuntimeMessage = (message, sender) =>
    new Promise((resolve) => {
      stub.events.onMessage.emit(message, sender, resolve);
    });

  // GET_UNBOUND_COMMANDS returns all unbound commands among Alt+1..9 & Alt+0
  const unboundResp = await sendRuntimeMessage({ type: 'GET_UNBOUND_COMMANDS' }, { tab: tabs[1] });
  assert.ok(!unboundResp.commands.includes('switch-tab-1'));
  for (const name of [
    'switch-tab-2',
    'switch-tab-3',
    'switch-tab-4',
    'switch-tab-5',
    'switch-tab-6',
    'switch-tab-7',
    'switch-tab-8',
    'switch-tab-9',
    'toggle-last-tab',
  ]) {
    assert.ok(unboundResp.commands.includes(name));
  }

  // GET_MY_BADGE returns badge + unboundCommands; null for pinned, collapsed-group, and non-normal windows
  const badgeFor11 = await sendRuntimeMessage({ type: 'GET_MY_BADGE' }, { tab: tabs[1] });
  assert.equal(badgeFor11.badge, 1);
  assert.ok(Array.isArray(badgeFor11.unboundCommands));
  assert.equal((await sendRuntimeMessage({ type: 'GET_MY_BADGE' }, { tab: tabs[0] })).badge, 2);
  assert.equal((await sendRuntimeMessage({ type: 'GET_MY_BADGE' }, { tab: tabs[2] })).badge, null);
  assert.equal((await sendRuntimeMessage({ type: 'GET_MY_BADGE' }, { tab: tabs[3] })).badge, null);
  assert.equal((await sendRuntimeMessage({ type: 'GET_MY_BADGE' }, { tab: tabs[4] })).badge, null);

  // SYNC_ALL rejects content scripts (sender.tab present), succeeds from popup
  const syncFromTab = await sendRuntimeMessage({ type: 'SYNC_ALL' }, { tab: tabs[1] });
  assert.deepEqual(syncFromTab, { ok: false });

  const syncFromPopup = await sendRuntimeMessage({ type: 'SYNC_ALL' }, {});
  assert.deepEqual(syncFromPopup, { ok: true });

  // FALLBACK_COMMAND rejects inactive tab, non-injectable URLs, and unknown commands
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'switch-tab-2' },
      { tab: tabs[0], url: 'https://one.test', frameId: 0 }
    ),
    { handled: false }
  );
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'switch-tab-2' },
      { tab: { ...tabs[1], url: 'chrome://settings' }, url: 'chrome://settings', frameId: 0 }
    ),
    { handled: false }
  );
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'unknown-cmd' },
      { tab: tabs[1], url: 'https://two.test', frameId: 0 }
    ),
    { handled: false }
  );

  // FALLBACK_COMMAND yields if shortcut is bound in Chrome
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'switch-tab-1' },
      { tab: tabs[1], url: 'https://two.test', frameId: 0 }
    ),
    { handled: false }
  );

  // FALLBACK_COMMAND executes Alt+2..9 & Alt+0 (including from an iframe frameId: 5) when unbound
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'switch-tab-2' },
      { tab: tabs[1], url: 'https://iframe.test/embed', frameId: 5 }
    ),
    { handled: true }
  );
  assert.equal(stub.updatedTabs.at(-1)?.tabId, 10);

  // Switch-tab-9 succeeds (tabs[0] is now active after switch-tab-2) and toggle-last-tab toggles MRU back to tabs[1]
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'switch-tab-9' },
      { tab: tabs[0], url: 'https://one.test', frameId: 0 }
    ),
    { handled: true }
  );
  assert.deepEqual(
    await sendRuntimeMessage(
      { type: 'FALLBACK_COMMAND', command: 'toggle-last-tab' },
      { tab: tabs[0], url: 'https://one.test', frameId: 0 }
    ),
    { handled: true }
  );
  assert.equal(stub.updatedTabs.at(-1)?.tabId, 11);
});

// ---------------------------------------------------------------------------
// 4. content.js: Classic Script VM Loading, Formatting, Controller & Fallback
// ---------------------------------------------------------------------------

test('content.js loads as classic script and exposes normalizeTitle & formatBadgedTitle', async () => {
  const { exports } = await loadContentScriptInVm();
  assert.ok(exports);

  assert.equal(exports.normalizeTitle('  Hello \n\t  World  '), 'Hello World');
  assert.equal(exports.normalizeTitle(null), '');

  assert.equal(exports.formatBadgedTitle('Inbox', 1), '[1] Inbox');
  assert.equal(exports.formatBadgedTitle('  Inbox \r\n 2  ', 5), '[5] Inbox 2');
  assert.equal(exports.formatBadgedTitle('', 3), '[3]');
  assert.equal(exports.formatBadgedTitle('   \t\n ', 9), '[9]');
  assert.equal(exports.formatBadgedTitle('  Docs  ', null), 'Docs');
  assert.equal(exports.formatBadgedTitle('Docs', 0), 'Docs');
  assert.equal(exports.formatBadgedTitle('Docs', 10), 'Docs');
});

test('content.js getFallbackCommandForKeyEvent & createFallbackKeyHandler cover Digit1..9/0 and isTrusted', async () => {
  const { exports } = await loadContentScriptInVm();
  const { getFallbackCommandForKeyEvent, createFallbackKeyHandler } = exports;

  // Digit1..Digit9 and Digit0 map cleanly
  for (let i = 1; i <= 9; i += 1) {
    assert.equal(
      getFallbackCommandForKeyEvent({
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: false,
        code: `Digit${i}`,
      }),
      `switch-tab-${i}`
    );
  }
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, code: 'Digit0' }), 'toggle-last-tab');

  // Numpad & invalid modifiers rejected
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, code: 'Numpad5' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, code: 'Numpad0' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: false, code: 'Digit5' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, ctrlKey: true, code: 'Digit5' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, metaKey: true, code: 'Digit5' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, shiftKey: true, code: 'Digit5' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, repeat: true, code: 'Digit5' }), null);
  assert.equal(getFallbackCommandForKeyEvent({ altKey: true, isComposing: true, code: 'Digit0' }), null);
  assert.equal(getFallbackCommandForKeyEvent(null), null);

  // requireTrusted flag rejects synthetic events
  assert.equal(
    getFallbackCommandForKeyEvent({ altKey: true, isTrusted: false, code: 'Digit5' }, true),
    null
  );
  assert.equal(
    getFallbackCommandForKeyEvent({ altKey: true, isTrusted: true, code: 'Digit5' }, true),
    'switch-tab-5'
  );

  // createFallbackKeyHandler only calls preventDefault() for trusted events matching unboundCommands,
  // and refreshes unboundCommands when FALLBACK_COMMAND returns { handled: false }
  const { win } = createFakeDom({});
  const sent = [];
  let runtimeId = 'ext-id';
  let serverUnbound = ['switch-tab-5', 'toggle-last-tab'];
  let fallbackReply = { handled: true };
  const handler = createFallbackKeyHandler({
    win,
    getRuntimeId: () => runtimeId,
    initialUnboundCommands: ['switch-tab-5', 'toggle-last-tab'],
    sendMessage: async (msg) => {
      sent.push(msg);
      if (msg.type === 'GET_UNBOUND_COMMANDS') {
        return { commands: serverUnbound };
      }
      return fallbackReply;
    },
  });

  handler.init();
  await Promise.resolve();
  sent.length = 0;

  let prevented = false;
  // Untrusted event -> ignored
  win.dispatch('keydown', {
    altKey: true,
    isTrusted: false,
    code: 'Digit5',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(sent.length, 0);

  // Bound command (Digit1 not in unboundCommands) -> not suppressed
  win.dispatch('keydown', {
    altKey: true,
    isTrusted: true,
    code: 'Digit1',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(sent.length, 0);

  // Unbound trusted Digit5 -> prevented & forwarded
  win.dispatch('keydown', {
    altKey: true,
    isTrusted: true,
    code: 'Digit5',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.deepEqual(structuredClone(sent), [{ type: 'FALLBACK_COMMAND', command: 'switch-tab-5' }]);

  // If background responds { handled: false } (e.g. user just bound Alt+5), handler refreshes unboundCommands
  sent.length = 0;
  serverUnbound = ['toggle-last-tab'];
  fallbackReply = { handled: false };
  win.dispatch('keydown', {
    altKey: true,
    isTrusted: true,
    code: 'Digit5',
    preventDefault() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(structuredClone(sent), [
    { type: 'FALLBACK_COMMAND', command: 'switch-tab-5' },
    { type: 'GET_UNBOUND_COMMANDS' },
  ]);
  assert.deepEqual(Array.from(handler.getState().unboundCommands), ['toggle-last-tab']);

  // Subsequent Digit5 is now recognized as bound and no longer suppressed
  sent.length = 0;
  prevented = false;
  win.dispatch('keydown', {
    altKey: true,
    isTrusted: true,
    code: 'Digit5',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(sent.length, 0);
  handler.cleanup();
});

test('content.js bootstrap runs createTitleController only in top frame while attaching keyHandler in iframes', async () => {
  const { exports, FakeHTMLDocument, FakeMutationObserver } = await loadContentScriptInVm();
  const topDom = createFakeDom({ FakeHTMLDocument, title: 'Top' });
  const frameDom = createFakeDom({ FakeHTMLDocument, title: 'Frame' });
  const sent = [];

  const stubChrome = {
    runtime: {
      id: 'ext-id',
      onMessage: createEventHub(),
      async sendMessage(msg) {
        sent.push(msg);
        if (msg.type === 'GET_MY_BADGE') return { badge: 1, unboundCommands: ['switch-tab-5'] };
        if (msg.type === 'GET_UNBOUND_COMMANDS') return { commands: ['switch-tab-5'] };
        return { handled: true };
      },
    },
  };

  const topBoot = exports.bootstrap({
    doc: topDom.doc,
    win: topDom.win,
    chromeApi: stubChrome,
    Observer: FakeMutationObserver,
    isTopFrame: true,
  });
  assert.ok(topBoot.controller);
  assert.equal(topBoot.keyHandler.getState().attached, true);

  const frameBoot = exports.bootstrap({
    doc: frameDom.doc,
    win: frameDom.win,
    chromeApi: stubChrome,
    Observer: FakeMutationObserver,
    isTopFrame: false,
  });
  assert.equal(frameBoot.controller, null);
  assert.equal(frameBoot.keyHandler.getState().attached, true);
  await Promise.resolve();
  assert.equal(frameDom.doc.title, 'Frame');

  let framePrevented = false;
  frameDom.win.dispatch('keydown', {
    altKey: true,
    isTrusted: true,
    code: 'Digit5',
    preventDefault() {
      framePrevented = true;
    },
  });
  assert.equal(framePrevented, true);
  assert.ok(sent.some((m) => m.type === 'FALLBACK_COMMAND' && m.command === 'switch-tab-5'));

  topBoot.cleanup();
  frameBoot.cleanup();
  assert.equal(frameBoot.keyHandler.getState().disposed, true);
});

test('content.js preserves genuine [1]-[9] titles, handles toggle off, and cleanup() restores baseTitle', async () => {
  const { exports, FakeHTMLDocument, FakeMutationObserver } = await loadContentScriptInVm();
  const { doc, win } = createFakeDom({
    FakeHTMLDocument,
    title: '[3] Bug fix',
  });

  const controller = exports.createTitleController({
    doc,
    win,
    Observer: FakeMutationObserver,
    getRuntimeId: () => 'ext-id',
    sendMessage: async () => ({ badge: null }),
  });

  assert.equal(controller.init(), true);

  controller.applySyncBadge(null);
  assert.equal(doc.title, '[3] Bug fix');

  controller.applySyncBadge(1);
  assert.equal(doc.title, '[1] [3] Bug fix');

  // cleanup() removes our [1] prefix and restores baseTitle after disconnecting observer
  controller.cleanup();
  assert.equal(doc.title, '[3] Bug fix');
  assert.equal(controller.getState().disposed, true);
  assert.equal(controller.getState().isObserving, false);
});

test('content.js syncSeq prevents stale GET_MY_BADGE replies from clobbering SYNC_BADGE', async () => {
  const { exports, FakeHTMLDocument, FakeMutationObserver } = await loadContentScriptInVm();
  const { doc, win } = createFakeDom({
    FakeHTMLDocument,
    title: 'Inbox',
  });

  let resolveQuery;
  const controller = exports.createTitleController({
    doc,
    win,
    Observer: FakeMutationObserver,
    getRuntimeId: () => 'ext-id',
    sendMessage: () =>
      new Promise((resolve) => {
        resolveQuery = resolve;
      }),
  });

  controller.init();
  controller.applySyncBadge(2);
  assert.equal(doc.title, '[2] Inbox');

  resolveQuery({ badge: 1 });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(doc.title, '[2] Inbox');
  assert.equal(controller.getState().appliedBadge, 2);
});

test('content.js skips non-HTML documents, defers prerendering, and handles bfcache & invalidation', async () => {
  const { exports, FakeHTMLDocument, FakeMutationObserver } = await loadContentScriptInVm();

  // 1. Non-HTML SVG document skipped completely
  const svg = createFakeDom({
    FakeHTMLDocument,
    title: 'Vector Graphic',
    namespaceURI: 'http://www.w3.org/2000/svg',
    isHtmlInstance: false,
    hasHead: false,
  });
  let svgSendCalled = false;
  const svgController = exports.createTitleController({
    doc: svg.doc,
    win: svg.win,
    Observer: FakeMutationObserver,
    getRuntimeId: () => 'ext-id',
    sendMessage: async () => {
      svgSendCalled = true;
      return { badge: 1 };
    },
  });
  assert.equal(svgController.init(), false);
  assert.equal(svgSendCalled, false);
  assert.equal(svg.doc.title, 'Vector Graphic');

  // 2. Prerendered document defers until prerenderingchange
  const pre = createFakeDom({
    FakeHTMLDocument,
    title: 'Prerendered',
    prerendering: true,
  });
  let badgeRequests = 0;
  const preController = exports.createTitleController({
    doc: pre.doc,
    win: pre.win,
    Observer: FakeMutationObserver,
    getRuntimeId: () => 'ext-id',
    sendMessage: async () => {
      badgeRequests += 1;
      return { badge: 3 };
    },
  });
  assert.equal(preController.init(), true);
  assert.equal(preController.getState().started, false);
  assert.equal(badgeRequests, 0);

  pre.doc.prerendering = false;
  pre.doc.dispatch('prerenderingchange');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(preController.getState().started, true);
  assert.equal(badgeRequests, 1);
  assert.equal(pre.doc.title, '[3] Prerendered');

  // 3. bfcache pagehide restores baseTitle; pageshow re-queries
  preController.handlePageHide({ persisted: true });
  assert.equal(pre.doc.title, 'Prerendered');
  assert.equal(preController.getState().isObserving, false);

  preController.handlePageShow({ persisted: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(badgeRequests, 2);
  assert.equal(pre.doc.title, '[3] Prerendered');

  // 4. Extension context invalidation cleans up and restores baseTitle when unchanged
  let runtimeId = 'ext-id';
  const inv = createFakeDom({ FakeHTMLDocument, title: 'Live Page' });
  const invController = exports.createTitleController({
    doc: inv.doc,
    win: inv.win,
    Observer: FakeMutationObserver,
    getRuntimeId: () => runtimeId,
    sendMessage: async () => ({ badge: 1 }),
  });
  invController.init();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(inv.doc.title, '[1] Live Page');

  runtimeId = undefined;
  invController.handleMutations();
  assert.equal(invController.getState().disposed, true);
  assert.equal(inv.doc.title, 'Live Page');
});

test('content.js observes newly created <title> after writeTitle and recovers via burst cooldown timer', async () => {
  const { exports, FakeHTMLDocument } = await loadContentScriptInVm();
  const createdObservers = [];
  class TrackingObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      this.takeRecordsCount = 0;
      this.disconnectCount = 0;
      createdObservers.push(this);
    }
    observe(target, options) {
      this.targets.push({ target, options });
    }
    disconnect() {
      this.disconnectCount += 1;
    }
    takeRecords() {
      this.takeRecordsCount += 1;
      return [];
    }
  }

  let currentNow = 1000;
  let scheduledCooldownCb = null;
  // Start with <head> present but NO <title> element yet
  const dom = createFakeDom({
    FakeHTMLDocument,
    title: 'SPA',
    hasHead: true,
    hasTitleEl: false,
  });
  const controller = exports.createTitleController({
    doc: dom.doc,
    win: dom.win,
    Observer: TrackingObserver,
    getRuntimeId: () => 'ext-id',
    sendMessage: async () => ({ badge: 1 }),
    now: () => currentNow,
    maxBurstWrites: 3,
    burstWindowMs: 200,
    setTimeoutFn: (fn) => {
      scheduledCooldownCb = fn;
      return 42;
    },
    clearTimeoutFn: () => {
      scheduledCooldownCb = null;
    },
  });

  controller.init();
  await Promise.resolve();
  await Promise.resolve();

  // writeTitle created <title> inside <head>, and ensureObserver() must have attached to it!
  assert.equal(createdObservers.length, 1);
  const titleEl = dom.getTitleEl();
  assert.ok(titleEl);
  assert.equal(createdObservers[0].targets.at(-1).target, titleEl);

  // Burst circuit-breaker stops after maxBurstWrites within burstWindowMs
  for (let i = 0; i < 5; i += 1) {
    dom.doc.title = 'Hijacked ' + i;
    controller.handleMutations();
    currentNow += 10;
  }
  assert.equal(dom.doc.title, 'Hijacked 4');
  assert.equal(typeof scheduledCooldownCb, 'function');

  // Advance past burstWindowMs and fire real cooldown callback -> recovers badge!
  currentNow += 250;
  scheduledCooldownCb();
  assert.equal(dom.doc.title, '[1] Hijacked 4');
});

test('content.js scheduleCooldownReapply recovers via real setTimeout callback', async () => {
  const { exports, FakeHTMLDocument, FakeMutationObserver } = await loadContentScriptInVm();
  const dom = createFakeDom({ FakeHTMLDocument, title: 'App' });
  const controller = exports.createTitleController({
    doc: dom.doc,
    win: dom.win,
    Observer: FakeMutationObserver,
    getRuntimeId: () => 'ext-id',
    sendMessage: async () => ({ badge: 4 }),
    maxBurstWrites: 2,
    burstWindowMs: 25,
  });

  controller.init();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(dom.doc.title, '[4] App');

  for (let i = 0; i < 4; i += 1) {
    dom.doc.title = 'Overwrite ' + i;
    controller.handleMutations();
  }
  assert.equal(dom.doc.title, 'Overwrite 3');

  // Wait for the real cooldown timer (> 25ms) to fire and restore [4]
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(dom.doc.title, '[4] Overwrite 3');
  controller.cleanup();
});

// ---------------------------------------------------------------------------
// 5. popup.js: Toggle State, Shortcuts Tab Lookup & Shortcut Statuses
// ---------------------------------------------------------------------------

test('popup.js summarizeCommandStatuses handles bound, unbound, and custom-remapped commands', () => {
  const allUnbound = summarizeCommandStatuses([
    { name: 'switch-tab-1', shortcut: 'Alt+1' },
    { name: 'switch-tab-2', shortcut: 'Alt+2' },
    { name: 'switch-tab-3', shortcut: 'Alt+3' },
    { name: 'switch-tab-4', shortcut: 'Alt+4' },
    { name: 'switch-tab-5', shortcut: '' },
    { name: 'switch-tab-6', shortcut: '' },
    { name: 'switch-tab-7', shortcut: '' },
    { name: 'switch-tab-8', shortcut: '' },
    { name: 'switch-tab-9', shortcut: '' },
    { name: 'toggle-last-tab', shortcut: '' },
  ]);
  assert.equal(allUnbound.autoText, 'Bound (4/4)');
  assert.equal(allUnbound.manualText, '0/6 in Chrome (web fallback active)');

  const remapped = summarizeCommandStatuses([
    { name: 'switch-tab-1', shortcut: 'Ctrl+Shift+1' },
    { name: 'switch-tab-2', shortcut: 'Alt+2' },
    { name: 'switch-tab-3', shortcut: 'Alt+3' },
    { name: 'switch-tab-4', shortcut: 'Alt+4' },
    { name: 'switch-tab-5', shortcut: 'Alt+5' },
    { name: 'switch-tab-6', shortcut: 'Alt+6' },
    { name: 'switch-tab-7', shortcut: 'Alt+7' },
    { name: 'switch-tab-8', shortcut: 'Alt+8' },
    { name: 'switch-tab-9', shortcut: 'Alt+9' },
    { name: 'toggle-last-tab', shortcut: 'Ctrl+0' },
  ]);
  assert.equal(remapped.autoText, '3/4 bound; Custom (Ctrl+Shift+1)');
  assert.equal(remapped.manualText, '5/6 bound; Custom (Ctrl+0)');

  const allBound = summarizeCommandStatuses([
    { name: 'switch-tab-1', shortcut: 'Alt+1' },
    { name: 'switch-tab-2', shortcut: 'Alt+2' },
    { name: 'switch-tab-3', shortcut: 'Alt+3' },
    { name: 'switch-tab-4', shortcut: 'Alt+4' },
    { name: 'switch-tab-5', shortcut: 'Alt+5' },
    { name: 'switch-tab-6', shortcut: 'Alt+6' },
    { name: 'switch-tab-7', shortcut: 'Alt+7' },
    { name: 'switch-tab-8', shortcut: 'Alt+8' },
    { name: 'switch-tab-9', shortcut: 'Alt+9' },
    { name: 'toggle-last-tab', shortcut: 'Alt+0' },
  ]);
  assert.equal(allBound.manualText, 'Bound (6/6)');

  const partialManual = summarizeCommandStatuses([
    { name: 'switch-tab-1', shortcut: '' },
    { name: 'switch-tab-2', shortcut: 'Alt+2' },
    { name: 'switch-tab-3', shortcut: 'Alt+3' },
    { name: 'switch-tab-4', shortcut: 'Alt+4' },
    { name: 'switch-tab-5', shortcut: 'Alt+5' },
    { name: 'toggle-last-tab', shortcut: 'Ctrl+0' },
  ]);
  assert.equal(partialManual.autoText, '3/4 bound; Alt+1 unbound');
  assert.equal(partialManual.manualText, '2/6 in Chrome (Custom (Ctrl+0); web fallback active)');
});

test('popup.js formatTabNotice covers pinned, discarded, restricted, non-HTTP, and web tabs', () => {
  assert.match(formatTabNotice({ pinned: true, url: 'https://example.com' }), /pinned/i);
  assert.match(formatTabNotice({ discarded: true, url: 'https://example.com' }), /discarded/i);
  assert.match(formatTabNotice({ url: 'chrome://extensions' }), /internal and Web Store/i);
  assert.match(
    formatTabNotice({ url: 'https://chromewebstore.google.com/detail/abc' }),
    /internal and Web Store/i
  );
  assert.match(formatTabNotice({ url: 'file:///C:/test.html' }), /http:\/\/ and https:\/\//i);
  assert.equal(formatTabNotice({ url: 'https://example.com' }), null);
  assert.equal(formatTabNotice(undefined), null);
});

test('popup.js findExistingShortcutsTab & initPopup handle toggle load, save, and error rollback', async () => {
  const queryArgs = [];
  const existing = await findExistingShortcutsTab({
    tabs: {
      async query(arg) {
        queryArgs.push(arg);
        return [
          { id: 1, url: 'https://example.com' },
          { id: 2, url: SHORTCUTS_URL },
        ];
      },
    },
  });
  assert.deepEqual(queryArgs, [{}]);
  assert.equal(existing?.id, 2);

  function createElement(id) {
    const listeners = new Map();
    return {
      id,
      checked: false,
      disabled: true,
      hidden: true,
      textContent: '',
      className: '',
      children: [],
      append(...nodes) {
        this.children.push(...nodes);
      },
      focus() {},
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
      async trigger(type) {
        const fn = listeners.get(type);
        if (fn) await fn();
      },
    };
  }

  const elements = {
    'toggle-badges': createElement('toggle-badges'),
    'error-banner': createElement('error-banner'),
    'tab-notice': createElement('tab-notice'),
    'status-auto': createElement('status-auto'),
    'status-manual': createElement('status-manual'),
    'open-shortcuts': createElement('open-shortcuts'),
    'shortcuts-fallback': createElement('shortcuts-fallback'),
  };
  const fakeDoc = {
    body: {},
    activeElement: null,
    getElementById: (id) => elements[id] || null,
    createTextNode: (text) => ({ textContent: text }),
    createElement: (tag) => createElement(tag),
  };

  let shouldFailSet = false;
  const storageValues = { badgesEnabled: true };
  let runtimeMessagesSent = 0;

  const popupCtrl = await initPopup({
    doc: fakeDoc,
    win: { close() {} },
    chromeApi: {
      runtime: {
        id: 'ext-id',
        async sendMessage() {
          runtimeMessagesSent += 1;
        },
      },
      storage: {
        onChanged: createEventHub(),
        local: {
          async get(defaults) {
            return { ...defaults, ...storageValues };
          },
          async set(next) {
            if (shouldFailSet) throw new Error('Quota failed');
            Object.assign(storageValues, next);
          },
        },
      },
      commands: {
        async getAll() {
          return [];
        },
      },
      tabs: {
        async query() {
          return [{ id: 1, pinned: true, url: 'https://example.com' }];
        },
      },
    },
  });

  // Initial load enables toggle and shows pinned-tab notice
  assert.equal(elements['toggle-badges'].checked, true);
  assert.equal(elements['toggle-badges'].disabled, false);
  assert.equal(elements['tab-notice'].hidden, false);
  assert.match(elements['tab-notice'].textContent, /pinned/i);

  // Toggling saves via storage.local.set without sending redundant SYNC_ALL
  elements['toggle-badges'].checked = false;
  await popupCtrl.handleToggleChange();
  assert.equal(storageValues.badgesEnabled, false);
  assert.equal(runtimeMessagesSent, 0);
  assert.equal(elements['toggle-badges'].disabled, false);

  // Storage failure reverts checkbox and displays role="alert" banner
  shouldFailSet = true;
  elements['toggle-badges'].checked = true;
  await popupCtrl.handleToggleChange();
  assert.equal(elements['toggle-badges'].checked, false);
  assert.equal(elements['error-banner'].hidden, false);
  assert.match(elements['error-banner'].textContent, /Quota failed/);

  popupCtrl.cleanup();
});

// ---------------------------------------------------------------------------
// 6. manifest.json: MV3 Structure & Permissions Validation
// ---------------------------------------------------------------------------

test('src/manifest.json satisfies MV3 constraints, permissions, commands, and entry files', async () => {
  const raw = await fs.readFile(path.join(SRC_DIR, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, '102');
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(manifest.permissions.includes('tabs'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.permissions.includes('tabGroups'));

  assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
  assert.deepEqual(manifest.background, {
    service_worker: 'background.js',
    type: 'module',
  });

  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].js, ['content.js']);
  assert.deepEqual(manifest.content_scripts[0].matches, ['http://*/*', 'https://*/*']);
  assert.equal(manifest.content_scripts[0].run_at, 'document_end');
  assert.equal(manifest.content_scripts[0].all_frames, true);
  assert.equal(manifest.content_scripts[0].type, undefined);

  assert.equal(manifest.action?.default_popup, 'popup.html');
  assert.equal(manifest.icons, undefined);

  const expectedCommands = [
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
  ];
  assert.deepEqual(Object.keys(manifest.commands).sort(), expectedCommands.slice().sort());

  const suggestedKeys = Object.entries(manifest.commands).filter(
    ([, cfg]) => cfg.suggested_key !== undefined
  );
  assert.ok(suggestedKeys.length <= 4, 'Chrome allows at most 4 suggested_key bindings');
  assert.equal(suggestedKeys.length, 4);
  for (let i = 1; i <= 4; i += 1) {
    assert.equal(manifest.commands[`switch-tab-${i}`].suggested_key.default, `Alt+${i}`);
  }

  for (const file of ['background.js', 'content.js', 'popup.html', 'popup.js']) {
    await assert.doesNotReject(() => fs.access(path.join(SRC_DIR, file)));
  }
});
