// Runs a userscript in tabs opened from a click on one of its tracked elements.
// The opener tab is muted as an activity source while the opened tab is registered here.

const OPENED_TAB_WATCH_TTL = 15000;
const OPENED_TAB_WATCH_LIMIT = 50;
const OPENED_TAB_ARM_GRACE = 2000;
const OPENED_TAB_MAX_INJECTIONS = 3;

// sourceTabId -> { scriptId, expiresAt }. One pending click per source tab, newest wins.
const openedTabWatches = new Map();
// tabId -> { sourceTabId, url, at }. Holds tabs that navigated before the click handler
// armed, so the arm message can still reach them.
const openedTabCandidates = new Map();
// Tabs an arm message already targeted; suppresses candidate recording until injection starts.
const openedTabClaimed = new Set();
// tabId -> { scriptId, sourceTabId, url, injections, loadPending }
const openedTabRedirects = new Map();
const openedTabPending = new Set();
const openedTabQueue = new Map();
let openedTabListenersReady = false;
let openedTabWarnedNoApi = false;

const openedTabPruneCandidates = (now) => {
  for (const [tabId, candidate] of openedTabCandidates) {
    if (now - candidate.at > OPENED_TAB_ARM_GRACE) openedTabCandidates.delete(tabId);
  }
};

// Arms the next tab opened by the sender tab. Called by the message router.
const openedTabArm = (sender, req) => {
  const sourceTabId = sender?.tab?.id;
  if (typeof sourceTabId !== "number" || sender?.frameId !== 0) return { ok: false, error: "No tab info" };

  const scriptId = typeof req?.scriptId === "string" ? req.scriptId : null;
  if (!scriptId || !VALID_SCRIPT_ID_RE.test(scriptId)) return { ok: false, error: "Invalid script id" };

  openedTabWatches.set(sourceTabId, {
    scriptId,
    expiresAt: Date.now() + OPENED_TAB_WATCH_TTL,
  });

  openedTabPruneCandidates(Date.now());

  // The tab can finish its first navigation before this message arrives.
  let newest = null;
  for (const [tabId, candidate] of openedTabCandidates) {
    if (candidate.sourceTabId !== sourceTabId) continue;
    if (!newest || candidate.at > newest.at) newest = { tabId, ...candidate };
  }
  if (newest?.url) {
    openedTabCandidates.delete(newest.tabId);
    openedTabWatches.delete(sourceTabId);
    openedTabClaimed.add(newest.tabId);
    openedTabInject(newest.tabId, { scriptId, url: newest.url, sourceTabId }, 1).catch(() => {});
  }

  if (openedTabWatches.size > OPENED_TAB_WATCH_LIMIT) {
    const now = Date.now();
    for (const [tabId, watch] of openedTabWatches) {
      if (openedTabWatches.size <= OPENED_TAB_WATCH_LIMIT) break;
      if (watch.expiresAt <= now) openedTabWatches.delete(tabId);
    }
    while (openedTabWatches.size > OPENED_TAB_WATCH_LIMIT) {
      openedTabWatches.delete(openedTabWatches.keys().next().value);
    }
  }

  return { ok: true };
};

// The userscript running in the tab, or null when the tab was not opened by a tracked click.
const openedTabScriptId = (tabId) => openedTabRedirects.get(tabId)?.scriptId || null;

// The tab that opened this one, or null when the tab was not opened by a tracked click.
const openedTabSourceTabId = (tabId) => openedTabRedirects.get(tabId)?.sourceTabId ?? null;

// A tab that opened a tracked tab stops sending activity, so the opened tab is the only source.
const openedTabIsSuppressedSource = (tabId) => {
  for (const redirect of openedTabRedirects.values()) {
    if (redirect.sourceTabId === tabId) return true;
  }
  return false;
};

const openedTabRelease = (tabId) => {
  openedTabRedirects.delete(tabId);
  openedTabQueue.delete(tabId);
};

const openedTabInject = async (tabId, watch, injections) => {
  if (openedTabPending.has(tabId)) {
    openedTabQueue.set(tabId, { watch, injections });
    return;
  }

  const execute = browser.userScripts?.execute;
  if (typeof execute !== "function") {
    if (!openedTabWarnedNoApi) {
      openedTabWarnedNoApi = true;
      logWarn("[background:openedTab]: browser.userScripts.execute is not available, opened tabs cannot run userscripts");
    }
    openedTabRelease(tabId);
    return;
  }

  openedTabPending.add(tabId);
  try {
    const script = (await scriptManager.storage.getScripts()).find((entry) => entry.id === watch.scriptId);
    if (!script) {
      logWarn("[background:openedTab]: Userscript no longer exists, skipping opened tab", { tabId, scriptId: watch.scriptId });
      openedTabRelease(tabId);
      return;
    }

    const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
    if (parserEnabledState[`enable_${script.id}`] === false) {
      openedTabRelease(tabId);
      return;
    }

    const parsed = new URL(watch.url);
    const host = normalizeHost(parsed.hostname);
    if (!host) {
      openedTabRelease(tabId);
      return;
    }

    const nonce = await getOrCreateScriptNonce(script.id);
    const targetScript = { ...script, domain: host, urlPatterns: [".*"] };
    const code = scriptManager.buildTrackDataScript(targetScript, nonce, { redirectTab: true });
    const world = scriptManager.resolveWorld(code);

    openedTabRedirects.set(tabId, { scriptId: script.id, sourceTabId: watch.sourceTabId, url: watch.url, injections });
    const results = await execute({ target: { tabId }, js: [{ code }], world, injectImmediately: true });
    const failure = Array.isArray(results) ? results.find((entry) => entry?.error) : null;
    if (failure) {
      openedTabRelease(tabId);
      logWarn("[background:openedTab]: Userscript injection reported an error", { tabId, scriptId: script.id, error: failure.error });
      return;
    }
    logInfo("[background:openedTab]: Userscript injected into opened tab", { tabId, scriptId: script.id, host, injections });
  } catch (err) {
    openedTabRelease(tabId);
    logError("[background:openedTab]: Failed to inject userscript into opened tab:", err);
  } finally {
    openedTabPending.delete(tabId);
    openedTabClaimed.delete(tabId);
    const queued = openedTabQueue.get(tabId);
    if (queued) {
      openedTabQueue.delete(tabId);
      openedTabInject(tabId, queued.watch, queued.injections);
    }
  }
};

const openedTabOnUpdated = (tabId, changeInfo, tab) => {
  const redirect = openedTabRedirects.get(tabId);

  if (redirect) {
    // A same-document URL change keeps the running script; only a new page load needs
    // another injection.
    if (changeInfo?.status === "loading") redirect.loadPending = true;
    if (!redirect.loadPending) return;
    // The loading event can arrive before the tab reports the new URL; wait for it or
    // for the load to finish so the injection uses the host of the new document.
    if (changeInfo?.status === "loading" && !changeInfo?.url) return;

    const url = typeof changeInfo?.url === "string" ? changeInfo.url : tab?.url;
    if (!url || !/^https?:\/\//i.test(url)) return;

    redirect.loadPending = false;
    if (redirect.injections >= OPENED_TAB_MAX_INJECTIONS) {
      openedTabRelease(tabId);
      return;
    }
    openedTabInject(tabId, { scriptId: redirect.scriptId, url, sourceTabId: redirect.sourceTabId }, redirect.injections + 1);
    return;
  }

  if (!changeInfo?.url && changeInfo?.status !== "loading") return;

  const url = typeof tab?.url === "string" ? tab.url : changeInfo?.url;
  if (!url || !/^https?:\/\//i.test(url)) return;

  const sourceTabId = tab?.openerTabId;
  if (typeof sourceTabId !== "number") return;

  const watch = openedTabWatches.get(sourceTabId);
  if (!watch) {
    if (openedTabClaimed.has(tabId)) return;
    openedTabPruneCandidates(Date.now());
    openedTabCandidates.set(tabId, { sourceTabId, url, at: Date.now() });
    return;
  }

  openedTabCandidates.delete(tabId);
  if (watch.expiresAt <= Date.now()) {
    openedTabWatches.delete(sourceTabId);
    return;
  }

  openedTabWatches.delete(sourceTabId);
  openedTabInject(tabId, { scriptId: watch.scriptId, url, sourceTabId }, 1);
};

const openedTabOnRemoved = (tabId) => {
  openedTabWatches.delete(tabId);
  openedTabCandidates.delete(tabId);
  openedTabClaimed.delete(tabId);
  openedTabPending.delete(tabId);
  openedTabRelease(tabId);
};

function openedTabSetup() {
  if (openedTabListenersReady) return;
  openedTabListenersReady = true;

  browser.tabs.onUpdated.addListener(openedTabOnUpdated);
  browser.tabs.onRemoved.addListener(openedTabOnRemoved);
}
