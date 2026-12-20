/**
 * Reverse Tab Switcher - Content Script
 * Classic script (no ES module syntax) for Chrome MV3 content_scripts.
 */
(function (globalScope) {
  'use strict';

  const BADGE_MIN = 1;
  const BADGE_MAX = 9;
  const BURST_MAX_WRITES = 10;
  const BURST_WINDOW_MS = 200;
  const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
  const FALLBACK_KEY_COMMANDS = {
    Digit1: 'switch-tab-1',
    Digit2: 'switch-tab-2',
    Digit3: 'switch-tab-3',
    Digit4: 'switch-tab-4',
    Digit5: 'switch-tab-5',
    Digit6: 'switch-tab-6',
    Digit7: 'switch-tab-7',
    Digit8: 'switch-tab-8',
    Digit9: 'switch-tab-9',
    Digit0: 'toggle-last-tab'
  };
  const DEFAULT_UNBOUND_FALLBACK_COMMANDS = [
    'switch-tab-5',
    'switch-tab-6',
    'switch-tab-7',
    'switch-tab-8',
    'switch-tab-9',
    'toggle-last-tab'
  ];

  /**
   * Normalizes ASCII whitespace according to HTML document.title rules.
   * @param {unknown} title
   * @returns {string}
   */
  function normalizeTitle(title) {
    if (typeof title !== 'string') {
      return '';
    }
    return title.trim().replace(/[\t\n\f\r ]+/g, ' ');
  }

  /**
   * Formats a base title with an optional reverse-index badge [1]-[9].
   * Formats empty titles as "[N]" with no trailing space.
   * @param {unknown} baseTitle
   * @param {number | null | undefined} badge
   * @returns {string}
   */
  function formatBadgedTitle(baseTitle, badge) {
    const normalized = normalizeTitle(baseTitle);
    if (
      typeof badge !== 'number' ||
      !Number.isInteger(badge) ||
      badge < BADGE_MIN ||
      badge > BADGE_MAX
    ) {
      return normalized;
    }
    if (normalized === '') {
      return '[' + badge + ']';
    }
    return '[' + badge + '] ' + normalized;
  }

  /**
   * Checks whether a document is a standard HTML document suitable for badging.
   * Skips XML, SVG, or documents missing documentElement.
   * @param {Document | null | undefined} doc
   * @returns {boolean}
   */
  function isSupportedHtmlDocument(doc) {
    if (!doc || !doc.documentElement) {
      return false;
    }
    if (typeof HTMLDocument !== 'undefined' && !(doc instanceof HTMLDocument)) {
      return false;
    }
    return doc.documentElement.namespaceURI === XHTML_NAMESPACE;
  }

  /**
   * Maps an Alt+1..9 or Alt+0 keydown event to its fallback command name,
   * or returns null for non-matching keys, AltGr (ctrlKey+altKey), or modifiers.
   * Pass requireTrusted = true to also enforce event.isTrusted === true.
   * @param {{
   *   altKey?: boolean,
   *   ctrlKey?: boolean,
   *   metaKey?: boolean,
   *   shiftKey?: boolean,
   *   repeat?: boolean,
   *   isComposing?: boolean,
   *   isTrusted?: boolean,
   *   code?: string
   * } | null | undefined} event
   * @param {boolean} [requireTrusted]
   * @returns {string | null}
   */
  function getFallbackCommandForKeyEvent(event, requireTrusted) {
    if (
      !event ||
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.repeat ||
      event.isComposing
    ) {
      return null;
    }
    if (requireTrusted && event.isTrusted !== true) {
      return null;
    }
    if (typeof event.code !== 'string') {
      return null;
    }
    return Object.prototype.hasOwnProperty.call(
      FALLBACK_KEY_COMMANDS,
      event.code
    )
      ? FALLBACK_KEY_COMMANDS[event.code]
      : null;
  }

  /**
   * @param {Window | EventTarget | null | undefined} win
   * @returns {boolean}
   */
  function isTopWindow(win) {
    if (!win) {
      return true;
    }
    try {
      const candidate = /** @type {Window} */ (win);
      if (!('top' in candidate) && !('self' in candidate)) {
        return true;
      }
      return candidate.self === candidate.top;
    } catch (_err) {
      return false;
    }
  }

  /**
   * Creates a title controller managing MutationObserver, SPA updates,
   * real [1]-[9] title preservation, bfcache, prerendering, and burst protection.
   * @param {{
   *   doc: Document,
   *   win?: EventTarget | null,
   *   Observer?: typeof MutationObserver | null,
   *   getRuntimeId?: () => (string | undefined),
   *   sendMessage?: (message: { type: string }) => Promise<any>,
   *   now?: () => number,
   *   setTimeoutFn?: typeof setTimeout,
   *   clearTimeoutFn?: typeof clearTimeout,
   *   maxBurstWrites?: number,
   *   burstWindowMs?: number,
   *   onStart?: () => void,
   *   onCleanup?: () => void,
   *   onUnboundCommands?: (commands: string[]) => void
   * }} options
   */
  function createTitleController(options) {
    const doc = options && options.doc;
    const win =
      options && 'win' in options
        ? options.win
        : typeof globalScope.addEventListener === 'function'
          ? globalScope
          : null;
    const Observer =
      options && 'Observer' in options
        ? options.Observer
        : typeof MutationObserver !== 'undefined'
          ? MutationObserver
          : null;
    const getRuntimeId =
      (options && options.getRuntimeId) ||
      function () {
        return typeof chrome !== 'undefined' && chrome && chrome.runtime
          ? chrome.runtime.id
          : undefined;
      };
    const sendMessage =
      (options && options.sendMessage) ||
      function (message) {
        return chrome.runtime.sendMessage(message);
      };
    const now = (options && options.now) || Date.now;
    const setTimeoutFn =
      (options && options.setTimeoutFn) ||
      (typeof setTimeout === 'function' ? setTimeout : null);
    const clearTimeoutFn =
      (options && options.clearTimeoutFn) ||
      (typeof clearTimeout === 'function' ? clearTimeout : null);
    const maxBurstWrites =
      options && typeof options.maxBurstWrites === 'number'
        ? options.maxBurstWrites
        : BURST_MAX_WRITES;
    const burstWindowMs =
      options && typeof options.burstWindowMs === 'number'
        ? options.burstWindowMs
        : BURST_WINDOW_MS;
    const onStart =
      options && typeof options.onStart === 'function' ? options.onStart : null;
    const onCleanup =
      options && typeof options.onCleanup === 'function'
        ? options.onCleanup
        : null;
    const onUnboundCommands =
      options && typeof options.onUnboundCommands === 'function'
        ? options.onUnboundCommands
        : null;

    /** @type {number | null} */
    let appliedBadge = null;
    /** @type {string | null} */
    let lastAppliedFullTitle = null;
    let baseTitle = '';
    /** @type {number | null} */
    let desiredBadge = null;
    let syncSeq = 0;

    /** @type {MutationObserver | null} */
    let observer = null;
    /** @type {Node | null} */
    let observedHead = null;
    /** @type {Node | null} */
    let observedTitle = null;
    /** @type {Node | null} */
    let observedRoot = null;

    /** @type {number[]} */
    let writeTimestamps = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    let cooldownTimerId = null;
    let disposed = false;
    let started = false;

    /** @type {EventListener | null} */
    let prerenderListener = null;
    /** @type {EventListener | null} */
    let pageHideListener = null;
    /** @type {EventListener | null} */
    let pageShowListener = null;

    /**
     * @returns {boolean}
     */
    function isRuntimeValid() {
      if (disposed) {
        return false;
      }
      try {
        return Boolean(getRuntimeId());
      } catch (_err) {
        return false;
      }
    }

    /**
     * @param {unknown} badge
     * @returns {number | null}
     */
    function normalizeBadge(badge) {
      if (
        typeof badge === 'number' &&
        Number.isInteger(badge) &&
        badge >= BADGE_MIN &&
        badge <= BADGE_MAX
      ) {
        return badge;
      }
      return null;
    }

    /**
     * @param {Element | null | undefined} head
     * @returns {Element | null}
     */
    function getTitleElement(head) {
      if (!head) {
        return null;
      }
      if (typeof head.querySelector === 'function') {
        return head.querySelector('title');
      }
      if (head.children) {
        for (let i = 0; i < head.children.length; i += 1) {
          const child = head.children[i];
          if (child && String(child.tagName).toUpperCase() === 'TITLE') {
            return child;
          }
        }
      }
      return null;
    }

    function clearCooldownTimer() {
      if (cooldownTimerId !== null && clearTimeoutFn) {
        clearTimeoutFn(cooldownTimerId);
        cooldownTimerId = null;
      }
    }

    function disconnectObserver() {
      if (observer) {
        observer.disconnect();
      }
      observedHead = null;
      observedTitle = null;
      observedRoot = null;
    }

    /**
     * Updates baseTitle from fresh document.title while preserving genuine
     * page titles that begin with [1]-[9].
     * @returns {string}
     */
    function reconcileBaseTitle() {
      const currentDocTitle = normalizeTitle(doc.title);
      if (appliedBadge !== null) {
        if (currentDocTitle === lastAppliedFullTitle) {
          return currentDocTitle;
        }
        const prefix = '[' + appliedBadge + '] ';
        if (
          baseTitle !== '' &&
          lastAppliedFullTitle !== null &&
          currentDocTitle.startsWith(lastAppliedFullTitle + ' ') &&
          currentDocTitle.startsWith(prefix)
        ) {
          baseTitle = currentDocTitle.slice(prefix.length);
        } else {
          baseTitle = currentDocTitle;
        }
      } else {
        baseTitle = currentDocTitle;
      }
      return currentDocTitle;
    }

    function scheduleCooldownReapply() {
      if (cooldownTimerId !== null || disposed || !setTimeoutFn) {
        return;
      }
      cooldownTimerId = setTimeoutFn(function () {
        cooldownTimerId = null;
        if (!isRuntimeValid()) {
          cleanup();
          return;
        }
        if (desiredBadge !== null) {
          reconcileAndApply(desiredBadge, false);
        }
      }, burstWindowMs);
    }

    /**
     * @param {string} targetTitle
     * @param {boolean} allowBypassBurst
     * @returns {boolean}
     */
    function writeTitle(targetTitle, allowBypassBurst) {
      if (doc.title !== targetTitle) {
        if (!allowBypassBurst) {
          const currentTime = now();
          writeTimestamps = writeTimestamps.filter(function (ts) {
            return currentTime - ts < burstWindowMs;
          });
          if (writeTimestamps.length >= maxBurstWrites) {
            scheduleCooldownReapply();
            return false;
          }
          writeTimestamps.push(currentTime);
        }
        doc.title = targetTitle;
      }
      if (observer && typeof observer.takeRecords === 'function') {
        observer.takeRecords();
      }
      return true;
    }

    function ensureObserver() {
      if (!Observer || !doc || disposed) {
        return;
      }
      if (!observer) {
        observer = new Observer(handleMutations);
      }
      const head = doc.head || null;
      const titleEl = getTitleElement(head);
      const root = doc.documentElement || null;

      if (head) {
        if (
          observedHead !== head ||
          observedTitle !== titleEl ||
          observedRoot !== null
        ) {
          observer.disconnect();
          observedRoot = null;
          observedHead = head;
          observedTitle = titleEl;
          observer.observe(head, { childList: true });
          if (titleEl) {
            observer.observe(titleEl, {
              childList: true,
              characterData: true,
              subtree: true
            });
          }
        }
      } else if (root) {
        if (
          observedRoot !== root ||
          observedHead !== null ||
          observedTitle !== null
        ) {
          observer.disconnect();
          observedHead = null;
          observedTitle = null;
          observedRoot = root;
          observer.observe(root, { childList: true });
        }
      }
    }

    /**
     * @param {number} badge
     * @param {boolean} allowBypassBurst
     */
    function reconcileAndApply(badge, allowBypassBurst) {
      const currentDocTitle = reconcileBaseTitle();
      const targetTitle = formatBadgedTitle(baseTitle, badge);
      if (currentDocTitle === targetTitle && doc.title === targetTitle) {
        appliedBadge = badge;
        lastAppliedFullTitle = targetTitle;
        ensureObserver();
        return;
      }
      const wrote = writeTitle(targetTitle, allowBypassBurst);
      if (wrote) {
        appliedBadge = badge;
        lastAppliedFullTitle = targetTitle;
      } else {
        appliedBadge = null;
        lastAppliedFullTitle = null;
      }
      ensureObserver();
    }

    function cleanup() {
      if (disposed) {
        return;
      }
      disposed = true;
      clearCooldownTimer();
      disconnectObserver();

      if (
        appliedBadge !== null &&
        doc &&
        normalizeTitle(doc.title) === lastAppliedFullTitle
      ) {
        writeTitle(baseTitle, true);
        appliedBadge = null;
        lastAppliedFullTitle = null;
      }

      if (prerenderListener && doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('prerenderingchange', prerenderListener);
      }
      prerenderListener = null;

      if (win && typeof win.removeEventListener === 'function') {
        if (pageHideListener) {
          win.removeEventListener('pagehide', pageHideListener);
        }
        if (pageShowListener) {
          win.removeEventListener('pageshow', pageShowListener);
        }
      }
      pageHideListener = null;
      pageShowListener = null;

      if (onCleanup) {
        onCleanup();
      }
    }

    function handleMutations() {
      if (!isRuntimeValid()) {
        cleanup();
        return;
      }
      if (desiredBadge === null) {
        disconnectObserver();
        return;
      }
      ensureObserver();
      reconcileAndApply(desiredBadge, false);
    }

    /**
     * @param {number | null | undefined} rawBadge
     */
    function applyBadgeInternal(rawBadge) {
      if (disposed) {
        return;
      }
      const nextBadge = normalizeBadge(rawBadge);
      desiredBadge = nextBadge;
      clearCooldownTimer();

      if (nextBadge === null) {
        disconnectObserver();
        if (appliedBadge !== null) {
          reconcileBaseTitle();
          writeTitle(baseTitle, true);
          appliedBadge = null;
          lastAppliedFullTitle = null;
        }
        return;
      }

      ensureObserver();
      reconcileAndApply(nextBadge, false);
    }

    /**
     * Applies an authoritative badge push (e.g. SYNC_BADGE), invalidating
     * any earlier in-flight GET_MY_BADGE requests.
     * @param {number | null | undefined} badge
     */
    function applySyncBadge(badge) {
      if (!isRuntimeValid()) {
        cleanup();
        return;
      }
      syncSeq += 1;
      applyBadgeInternal(badge);
    }

    /**
     * Applies a GET_MY_BADGE response only if no newer sync has occurred.
     * @param {number | null | undefined} badge
     * @param {number} reqSeq
     */
    function applyQueriedBadge(badge, reqSeq) {
      if (!isRuntimeValid()) {
        cleanup();
        return;
      }
      if (reqSeq !== syncSeq) {
        return;
      }
      applyBadgeInternal(badge);
    }

    /**
     * Requests the current tab's badge from the service worker.
     * @returns {Promise<number | null>}
     */
    function requestMyBadge() {
      if (!isRuntimeValid()) {
        cleanup();
        return Promise.resolve(null);
      }
      const reqSeq = syncSeq;
      try {
        return Promise.resolve(sendMessage({ type: 'GET_MY_BADGE' }))
          .then(function (response) {
            if (!isRuntimeValid()) {
              cleanup();
              return null;
            }
            if (
              onUnboundCommands &&
              response &&
              typeof response === 'object' &&
              Array.isArray(response.unboundCommands)
            ) {
              onUnboundCommands(response.unboundCommands);
            }
            if (reqSeq !== syncSeq) {
              return null;
            }
            const badge =
              response && typeof response === 'object' ? response.badge : null;
            applyQueriedBadge(badge, reqSeq);
            return normalizeBadge(badge);
          })
          .catch(function () {
            if (!isRuntimeValid()) {
              cleanup();
            }
            return null;
          });
      } catch (_err) {
        if (!isRuntimeValid()) {
          cleanup();
        }
        return Promise.resolve(null);
      }
    }

    /**
     * @param {PageTransitionEvent | { persisted?: boolean } | null | undefined} event
     */
    function handlePageHide(event) {
      if (!event || !event.persisted) {
        return;
      }
      syncSeq += 1;
      clearCooldownTimer();
      disconnectObserver();
      if (appliedBadge !== null) {
        reconcileBaseTitle();
        writeTitle(baseTitle, true);
        appliedBadge = null;
        lastAppliedFullTitle = null;
      }
      desiredBadge = null;
    }

    /**
     * @param {PageTransitionEvent | { persisted?: boolean } | null | undefined} event
     */
    function handlePageShow(event) {
      if (!event || !event.persisted) {
        return;
      }
      if (!isRuntimeValid()) {
        cleanup();
        return;
      }
      syncSeq += 1;
      clearCooldownTimer();
      requestMyBadge();
    }

    function start() {
      if (started || disposed || !isRuntimeValid()) {
        if (!isRuntimeValid()) {
          cleanup();
        }
        return false;
      }
      if (!isSupportedHtmlDocument(doc)) {
        return false;
      }
      started = true;

      if (win && typeof win.addEventListener === 'function') {
        pageHideListener = handlePageHide;
        pageShowListener = handlePageShow;
        win.addEventListener('pagehide', pageHideListener);
        win.addEventListener('pageshow', pageShowListener);
      }

      if (onStart) {
        onStart();
      }

      requestMyBadge();
      return true;
    }

    /**
     * @returns {boolean}
     */
    function init() {
      if (disposed || !isRuntimeValid()) {
        cleanup();
        return false;
      }
      if (!isSupportedHtmlDocument(doc)) {
        return false;
      }
      if (
        /** @type {Document & { prerendering?: boolean }} */ (doc).prerendering ===
          true &&
        typeof doc.addEventListener === 'function'
      ) {
        prerenderListener = function () {
          prerenderListener = null;
          start();
        };
        doc.addEventListener('prerenderingchange', prerenderListener, {
          once: true
        });
        return true;
      }
      return start();
    }

    /**
     * Returns an immutable snapshot of internal controller state for testing.
     */
    function getState() {
      return {
        appliedBadge: appliedBadge,
        desiredBadge: desiredBadge,
        lastAppliedFullTitle: lastAppliedFullTitle,
        baseTitle: baseTitle,
        syncSeq: syncSeq,
        disposed: disposed,
        started: started,
        isObserving: Boolean(observedHead || observedTitle || observedRoot)
      };
    }

    return {
      init: init,
      start: start,
      applySyncBadge: applySyncBadge,
      applyQueriedBadge: applyQueriedBadge,
      requestMyBadge: requestMyBadge,
      handleMutations: handleMutations,
      handlePageHide: handlePageHide,
      handlePageShow: handlePageShow,
      cleanup: cleanup,
      getState: getState
    };
  }

  /**
   * Creates a capture-phase keydown fallback handler for unbound Chrome commands.
   * Only suppresses and forwards trusted keydown events matching currently unbound commands.
   * @param {{
   *   win?: EventTarget | null,
   *   getRuntimeId?: () => (string | undefined),
   *   sendMessage?: (message: { type: string, command?: string }) => Promise<any>,
   *   initialUnboundCommands?: string[],
   *   onInvalidate?: () => void
   * }} [options]
   */
  function createFallbackKeyHandler(options) {
    const win =
      options && 'win' in options
        ? options.win
        : typeof globalScope.addEventListener === 'function'
          ? globalScope
          : null;
    const getRuntimeId =
      (options && options.getRuntimeId) ||
      function () {
        return typeof chrome !== 'undefined' && chrome && chrome.runtime
          ? chrome.runtime.id
          : undefined;
      };
    const sendMessage =
      (options && options.sendMessage) ||
      function (message) {
        return chrome.runtime.sendMessage(message);
      };
    const onInvalidate =
      options && typeof options.onInvalidate === 'function'
        ? options.onInvalidate
        : null;

    const initialCommands =
      options && Array.isArray(options.initialUnboundCommands)
        ? options.initialUnboundCommands
        : DEFAULT_UNBOUND_FALLBACK_COMMANDS;
    let unboundCommands = new Set(initialCommands);
    let disposed = false;
    let attached = false;

    /**
     * @returns {boolean}
     */
    function isRuntimeValid() {
      if (disposed) {
        return false;
      }
      try {
        return Boolean(getRuntimeId());
      } catch (_err) {
        return false;
      }
    }

    /**
     * @param {unknown} commands
     */
    function setUnboundCommands(commands) {
      if (disposed || !Array.isArray(commands)) {
        return;
      }
      unboundCommands = new Set(
        commands.filter(function (cmd) {
          return typeof cmd === 'string';
        })
      );
    }

    function invalidate() {
      cleanup();
      if (onInvalidate) {
        onInvalidate();
      }
    }

    /**
     * @returns {Promise<string[]>}
     */
    function refreshUnboundCommands() {
      if (!isRuntimeValid()) {
        invalidate();
        return Promise.resolve([]);
      }
      try {
        return Promise.resolve(sendMessage({ type: 'GET_UNBOUND_COMMANDS' }))
          .then(function (response) {
            if (!isRuntimeValid()) {
              invalidate();
              return [];
            }
            if (
              response &&
              typeof response === 'object' &&
              Array.isArray(response.commands)
            ) {
              setUnboundCommands(response.commands);
              return Array.from(unboundCommands);
            }
            return Array.from(unboundCommands);
          })
          .catch(function () {
            if (!isRuntimeValid()) {
              invalidate();
            }
            return Array.from(unboundCommands);
          });
      } catch (_err) {
        if (!isRuntimeValid()) {
          invalidate();
        }
        return Promise.resolve(Array.from(unboundCommands));
      }
    }

    /**
     * @param {KeyboardEvent | any} event
     */
    function handleKeyDown(event) {
      if (disposed) {
        return;
      }
      const command = getFallbackCommandForKeyEvent(event, true);
      if (!command || !unboundCommands.has(command)) {
        return;
      }
      if (!isRuntimeValid()) {
        invalidate();
        return;
      }
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      try {
        Promise.resolve(
          sendMessage({
            type: 'FALLBACK_COMMAND',
            command: command
          })
        )
          .then(function (response) {
            if (
              response &&
              typeof response === 'object' &&
              response.handled === false
            ) {
              refreshUnboundCommands();
            }
          })
          .catch(function () {
            if (!isRuntimeValid()) {
              invalidate();
            }
          });
      } catch (_err) {
        if (!isRuntimeValid()) {
          invalidate();
        }
      }
    }

    function handleFocus() {
      refreshUnboundCommands();
    }

    function init() {
      if (disposed || attached || !isRuntimeValid()) {
        if (!isRuntimeValid()) {
          invalidate();
        }
        return false;
      }
      attached = true;
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('keydown', handleKeyDown, true);
        win.addEventListener('focus', handleFocus);
      }
      refreshUnboundCommands();
      return true;
    }

    function cleanup() {
      if (disposed) {
        return;
      }
      disposed = true;
      if (attached && win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('keydown', handleKeyDown, true);
        win.removeEventListener('focus', handleFocus);
      }
      attached = false;
    }

    function getState() {
      return {
        disposed: disposed,
        attached: attached,
        unboundCommands: Array.from(unboundCommands)
      };
    }

    return {
      init: init,
      cleanup: cleanup,
      handleKeyDown: handleKeyDown,
      refreshUnboundCommands: refreshUnboundCommands,
      setUnboundCommands: setUnboundCommands,
      getState: getState
    };
  }

  /**
   * Bootstraps the title controller (top frame only) and fallback keydown handler
   * (all frames) for a content-script execution context.
   * @param {{
   *   doc?: Document | null,
   *   win?: (Window & EventTarget) | EventTarget | null,
   *   chromeApi?: typeof chrome | null,
   *   Observer?: typeof MutationObserver | null,
   *   isTopFrame?: boolean
   * }} [deps]
   */
  function bootstrap(deps) {
    const doc =
      deps && 'doc' in deps
        ? deps.doc
        : typeof document !== 'undefined'
          ? document
          : null;
    const win =
      deps && 'win' in deps
        ? deps.win
        : globalScope;
    const chromeApi =
      deps && 'chromeApi' in deps
        ? deps.chromeApi
        : typeof chrome !== 'undefined'
          ? chrome
          : null;
    const isTopFrame =
      deps && typeof deps.isTopFrame === 'boolean'
        ? deps.isTopFrame
        : isTopWindow(win);

    /** @type {((msg: any) => void) | null} */
    let onMessageListener = null;
    /** @type {EventListener | null} */
    let prerenderKeyListener = null;
    let cleanedUp = false;

    const getRuntimeId = function () {
      return chromeApi && chromeApi.runtime ? chromeApi.runtime.id : undefined;
    };
    const sendMessage = function (message) {
      return chromeApi.runtime.sendMessage(message);
    };

    /** @type {ReturnType<typeof createTitleController> | null} */
    let controller = null;
    /** @type {ReturnType<typeof createFallbackKeyHandler>} */
    const keyHandler = createFallbackKeyHandler({
      win: win,
      getRuntimeId: getRuntimeId,
      sendMessage: sendMessage,
      onInvalidate: function () {
        cleanupAll();
      }
    });

    function cleanupAll() {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;

      if (
        prerenderKeyListener &&
        doc &&
        typeof doc.removeEventListener === 'function'
      ) {
        doc.removeEventListener('prerenderingchange', prerenderKeyListener);
      }
      prerenderKeyListener = null;

      if (
        onMessageListener &&
        chromeApi &&
        chromeApi.runtime &&
        chromeApi.runtime.onMessage
      ) {
        try {
          chromeApi.runtime.onMessage.removeListener(onMessageListener);
        } catch (_err) {
          // Extension context already invalidated.
        }
      }
      onMessageListener = null;

      keyHandler.cleanup();
      if (controller) {
        controller.cleanup();
      }
    }

    function startKeyHandler() {
      if (cleanedUp) {
        return;
      }
      if (
        doc &&
        /** @type {Document & { prerendering?: boolean }} */ (doc).prerendering ===
          true &&
        typeof doc.addEventListener === 'function'
      ) {
        prerenderKeyListener = function () {
          prerenderKeyListener = null;
          keyHandler.init();
        };
        doc.addEventListener('prerenderingchange', prerenderKeyListener, {
          once: true
        });
        return;
      }
      keyHandler.init();
    }

    if (isTopFrame && doc) {
      const controllerOptions = {
        doc: doc,
        win: win,
        getRuntimeId: getRuntimeId,
        sendMessage: sendMessage,
        onUnboundCommands: function (commands) {
          keyHandler.setUnboundCommands(commands);
        },
        onStart: function () {
          if (chromeApi && chromeApi.runtime && chromeApi.runtime.onMessage) {
            onMessageListener = function (message) {
              if (!getRuntimeId()) {
                cleanupAll();
                return;
              }
              if (message && message.type === 'SYNC_BADGE' && controller) {
                controller.applySyncBadge(message.badge);
              }
            };
            chromeApi.runtime.onMessage.addListener(onMessageListener);
          }
        },
        onCleanup: function () {
          cleanupAll();
        }
      };
      if (deps && 'Observer' in deps) {
        controllerOptions.Observer = deps.Observer;
      }
      controller = createTitleController(controllerOptions);
      controller.init();
    }

    startKeyHandler();

    return {
      controller: controller,
      keyHandler: keyHandler,
      cleanup: cleanupAll
    };
  }

  globalScope.__rtsContentExports = {
    normalizeTitle: normalizeTitle,
    formatBadgedTitle: formatBadgedTitle,
    isSupportedHtmlDocument: isSupportedHtmlDocument,
    getFallbackCommandForKeyEvent: getFallbackCommandForKeyEvent,
    createTitleController: createTitleController,
    createFallbackKeyHandler: createFallbackKeyHandler,
    bootstrap: bootstrap
  };

  if (
    typeof chrome !== 'undefined' &&
    chrome &&
    chrome.runtime &&
    chrome.runtime.id &&
    !globalScope.__rtsInitialized
  ) {
    globalScope.__rtsInitialized = true;
    bootstrap();
  }
})(globalThis);
