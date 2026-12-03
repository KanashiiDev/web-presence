// Cancels a tab's pending audible timer, if any. Returns true when a timer was cancelled.
function clearAudibleTimer(tabId) {
  if (state.audibleTimers?.has(tabId)) {
    clearTimeout(state.audibleTimers.get(tabId));
    state.audibleTimers.delete(tabId);
    return true;
  }
  return false;
}

// Aborts a tab's pending server fetch, if any. Returns true when one was aborted.
function abortPendingFetch(tabId) {
  const controller = state.pendingFetches.get(tabId);
  state.pendingFetches.delete(tabId);
  if (!controller) return false;
  controller.abort();
  return true;
}

// Returns the open Discord tabs used by the web-only bridge.
async function getDiscordTabs() {
  return browser.tabs.query({ url: ["https://discord.com/*"] });
}
