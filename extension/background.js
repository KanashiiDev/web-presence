import "./libs/browser-polyfill.js";
import "./libs/pako.js";

const state = {
  serverPort: CONFIG.serverPort,
  discordWebPort: CONFIG.discordWebPort,
  webOnlyMode: false,
  isLoopRunning: false,
  activeTabMap: new Map(),
  tabUrlMap: new Map(),
  audibleTimers: new Map(),
  cleanupQueue: new Set(),
  pendingUpdates: new Map(),
  historyCounters: new Map(),
  historyBlockMap: new Map(),
  lastLoopTime: 0,
  parserList: [],
  parserListLoaded: false,
  parserListLoading: null,
  parserMap: {},
  pendingClear: new Set(),
  pendingFetches: new Map(),
  mainLoopTimer: null,
  parserReloadDebounce: null,
  activityPriority: [],
  customStatusEnabled: false,
  customStatusProfile: null,
  customStatusLastSend: 0,
  customStatusSendTimer: null,
  customStatusSendInterval: null,
  customStatusClientId: null,
  customStatusIdentityLocked: false,
  customStatusCaptureTimer: null,
  lastFm: { enabled: false, apiKey: "", apiSecret: "", sessionKey: "", sources: [] },
  rpcPaused: false,
  historyRecordingEnabled: true,
  lastRpcClientId: null,
};

const getEnabledParsers = () => state.parserList.filter((p) => p.isEnabled);
const historyData = () => loadHistory();

const historyMutex = createMutex();
async function scheduleHistoryAdd(tabId, activityData) {
  if (state.historyRecordingEnabled === false) return;
  // No history entries while the custom status owns the activity
  if (state.customStatusEnabled) return;
  if (!tabId || !Number.isInteger(tabId)) return;
  if (!activityData?.title || !activityData?.artist) return;

  const block = state.historyBlockMap.get(tabId);
  if (block?.blocked) {
    if (state.historyCounters) state.historyCounters.delete(tabId);
    return;
  }

  if (!state.historyCounters) state.historyCounters = new Map();
  const key = `${activityData.title}::${activityData.artist}::${activityData.source}`;
  const tracker = state.historyCounters.get(tabId);
  const now = Date.now();

  if (!tracker || tracker.lastKey !== key) {
    logInfo("[background:scheduleHistoryAdd]: New activity detected for tab:", tabId, "title:", activityData.title, "artist:", activityData.artist);
    state.historyCounters.set(tabId, { lastKey: key, startTime: now });
    return;
  }

  if (now - tracker.startTime >= 27000) {
    await historyMutex(async () => {
      try {
        const history = await historyData();

        const last = history[0];
        const sameAsLast = last && last.t === activityData.title && last.a === activityData.artist && last.s === activityData.source;
        const activeTab = state.activeTabMap.get(tabId);
        let saveHistory = true;

        if (activeTab?.parserId) {
          const parserSettings = await getParserSettings(activeTab.parserId);
          saveHistory = parserSettings?.saveHistory ?? true;
        }

        if (!sameAsLast && saveHistory) {
          // Add to History
          logInfo("[background:scheduleHistoryAdd]: Adding to history - title:", activityData.title, "artist:", activityData.artist, "source:", activityData.source);
          await addToHistory({
            image: activityData.image,
            title: activityData.title,
            artist: activityData.artist,
            source: activityData.source,
            link: activityData.link || activityData.songUrl,
            mode: activityData.mode,
            date: tracker.startTime || now,
          });

          // Scrobble the newly committed track to Last.fm
          lastfmScrobbleTrack({
            title: activityData.title,
            artist: activityData.artist,
            source: activityData.source,
            date: tracker.startTime || now,
            mode: activityData.mode,
          });
        } else {
          if (!saveHistory) {
            logInfo("[background:scheduleHistoryAdd]: Skipped - saveHistory disabled for parser:", activeTab?.parserId);
          } else if (!tracker.skipLogged) {
            logInfo(
              "[background:scheduleHistoryAdd]: Skipped - activity already processed: title:",
              activityData.title,
              "artist:",
              activityData.artist,
              "source:",
              activityData.source,
            );
            state.historyCounters.set(tabId, { ...tracker, skipLogged: true });
          }
        }
      } catch (error) {
        logError("[background:scheduleHistoryAdd]: History add error:", error);
      }
    });
  }
}

// Load Parser Lists - Processes the saved list
async function loadParserList() {
  try {
    // If it is loading, do not process it again
    if (state.parserListLoading) {
      await state.parserListLoading;
    }

    const { userParserSelectors = [], userScriptsList = [] } = await browser.storage.local.get(["userParserSelectors", "userScriptsList"]);
    logInfo(`Loaded ${userParserSelectors.length} selector, ${userScriptsList.length} userscript parsers`);

    // Selector Parsers
    const userList = userParserSelectors.map((u) => {
      const fallbackId = generateParserKey(u.domain, u.urlPatterns || [".*"]);
      return {
        ...u,
        id: u.id || fallbackId,
        urlPatterns: u.urlPatterns || u.selectors?.regex || [".*"],
        userAdd: true,
      };
    });

    // UserScript Parsers
    const userScriptList = userScriptsList.map((u) => {
      const fallbackId = generateParserKey(u.domain, u.urlPatterns || [".*"], u.authors);
      return {
        ...u,
        id: u.id || fallbackId,
        urlPatterns: u.urlPatterns || [".*"],
        userScript: true,
      };
    });

    // Merge the lists
    const allParsers = [...userList, ...userScriptList];

    // Get Enable settings from storage and apply them to the parsers
    const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");

    state.parserList = allParsers.map((p) => ({
      ...p,
      isEnabled: parserEnabledState[`enable_${p.id}`] !== false,
      settings: {},
    }));

    // If there is an 'enable_' setting in the cache, use it.
    state.parserMap = Object.fromEntries(state.parserList.map((p) => [`${p.id}`, p]));
    state.parserListLoaded = true;
  } catch (error) {
    logError("[background:loadParserList]: ParserList loading failed:", error);
    state.parserList = [];
    state.parserMap = {};
    state.parserListLoaded = true;
    throw error;
  }
}

// Retrieves the parser settings from storage.
async function getParserSettings(parserId) {
  if (!parserId) return {};

  try {
    const cached = state.parserMap?.[parserId]?.settings;
    if (cached && Object.keys(cached).length > 0) {
      return cached;
    }

    const { parserSettings = {}, statusDisplayType } = await browser.storage.local.get(["parserSettings", "statusDisplayType"]);

    const parserKey = `settings_${parserId}`;
    const rawSettings = parserSettings?.[parserKey] ?? {};

    const parsedSettings =
      typeof rawSettings === "object" && rawSettings !== null ? Object.fromEntries(Object.entries(rawSettings).map(([key, obj]) => [key, obj?.value])) : {};

    parsedSettings.statusDisplayType = statusDisplayType || "1";

    if (state.parserMap?.[parserId]) {
      state.parserMap[parserId].settings = parsedSettings;
    }

    return parsedSettings;
  } catch (err) {
    logError("[background:getParserSettings]: getParserSettings failed:", err);
    return {};
  }
}

// Load the parsers once, return true if they exist.
const parserListMutex = createMutex();
const loadParserListOnce = async (force = false) => {
  return parserListMutex(async () => {
    if (!force && state.parserListLoaded) {
      return true;
    }

    if (force) {
      state.parserListLoaded = false;
      state.parserListLoading = null;
    }

    if (state.parserListLoading) {
      return state.parserListLoading;
    }

    state.parserListLoading = (async () => {
      try {
        await loadParserList();
        state.parserListLoaded = true;
        return true;
      } catch (e) {
        logError("[background:loadParserListOnce]: ParserList load failed", e);
        return false;
      } finally {
        state.parserListLoading = null;
      }
    })();

    return state.parserListLoading;
  });
};

const parserReady = async (force = false) => {
  await loadParserListOnce(force);
};

const activeTabMutex = createMutex();

// Activity priority: parsers listed first (by saved order) outrank unlisted ones
const getParserPriorityRank = (parserId) => {
  const index = state.activityPriority.indexOf(parserId);
  return index === -1 ? state.activityPriority.length : index;
};

const getMatchedPriorityRank = (matchedParsers) => Math.min(...matchedParsers.map((p) => getParserPriorityRank(p.id)), state.activityPriority.length);

const getBestPriorityParser = (matchedParsers) =>
  matchedParsers.reduce((best, parser) => (getParserPriorityRank(parser.id) < getParserPriorityRank(best.id) ? parser : best), matchedParsers[0]);

// Chooses the best matched tab: lowest priority rank first, focused (active) tab preferred on ties.
const pickPriorityTab = (matchedTabsMap) => {
  let best = null;
  matchedTabsMap.forEach((value, tabId) => {
    const rank = getMatchedPriorityRank(value.matched);
    const active = !!value.tab.active;
    if (!best || rank < best.rank || (rank === best.rank && active && !best.active)) {
      best = { tabId, rank, active };
    }
  });
  return best;
};
// RPC and Tab Cleaning operations
const clearRpcForTab = async (tabId, reason = "Tab closed") => {
  return activeTabMutex(async () => {
    // If a clear is already in-progress, skip
    if (!state.activeTabMap.has(tabId) && !state.pendingClear.has(tabId)) {
      return;
    }

    if (state.pendingClear.has(tabId)) {
      logInfo(`[background:clearRpcForTab]: Clear already pending for tab ${tabId}, skipping`, { tabId });
      return;
    }

    const wasActive = state.activeTabMap.has(tabId);
    state.pendingClear.add(tabId);

    try {
      // Clear pending update timeouts
      const pending = state.pendingUpdates.get(tabId);
      if (pending?.timeout) {
        clearTimeout(pending.timeout);
        logInfo(`[background:clearRpcForTab]: cleared pending update for tab ${tabId}`, { tabId });
      }
      state.pendingUpdates.delete(tabId);

      // if there is an audible timer, cancel it
      if (state.audibleTimers?.has(tabId)) {
        clearTimeout(state.audibleTimers.get(tabId));
        state.audibleTimers.delete(tabId);
      }

      // Abort the pending fetch
      const controller = state.pendingFetches.get(tabId);
      if (controller) {
        controller.abort();
        logInfo(`[background:clearRpcForTab]: aborted fetch for tab ${tabId}`, { tabId });
      }
      state.pendingFetches.delete(tabId);

      if (wasActive) {
        let tab;
        try {
          tab = await browser.tabs.get(tabId);
        } catch (err) {
          if (err.message.includes("No tab with id")) {
            logInfo(`[background:clearRpcForTab]: Tab ${tabId} is already closed, RPC cleanup skipped.`, { tabId });
          }
        }

        const title = tab?.title || "";
        const url = tab?.url || "";
        const domain = url ? new URL(url).host : "";
        const stored = await browser.storage.local.get("debugMode");
        const debugMode = stored.debugMode === 1 ? true : CONFIG.debugMode;
        if (debugMode && state.lastUpdateStatus !== "skipped") {
          console.groupCollapsed(
            `%c[WEB-PRESENCE - INFO] Clearing RPC for tab ${tabId}%c ${url ? "| " + url : ""}`,
            "color: ddd; background-color: #2a4645ff; padding: 2px 4px; border-radius: 3px;",
            "color: #5bc0de; font-weight: bold;",
          );
          if (tab) {
            console.log(`Title: %c${title}`, "color: #f0ad4e; font-weight: bold;");
            console.log(`Domain: %c${domain}`, "color: #5cb85c; text-decoration: underline;");
          }
          console.log(`Reason: %c${reason}`, "color: #0275d8; font-weight: bold;");
          console.groupEnd();
        }
        logInfo(`[background:clearRpcForTab]: Clearing RPC for tab ${tabId} - reason: ${reason}`, { tabId, hostname: domain, tabUrl: url });
        // While the custom status is enabled it owns Discord RPC - tab clears must not reset it
        if (state.customStatusEnabled) {
          logInfo(`[background:clearRpcForTab]: Custom status enabled, clear skipped for tab ${tabId}`, { tabId, hostname: domain, tabUrl: url });
        } else if (state.webOnlyMode) {
          await sendToWebOnlyBridge({ activity: null });
          logInfo(`[background:clearRpcForTab]: Cleared RPC for tab ${tabId} via web-only`, { tabId, hostname: domain, tabUrl: url });
        } else {
          try {
            const response = await fetchWithTimeout(
              `http://localhost:${state.serverPort}/clear-rpc`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ clientId: `tab_${tabId}` }),
              },
              CONFIG.requestTimeout,
            );
            if (typeof response?.ok === "boolean" && !response.ok) {
              const errorBody = await response.json().catch(() => ({}));
              const detail = errorBody && typeof errorBody === "object" && errorBody.error ? String(errorBody.error) : "unknown";
              throw new Error(`HTTP ${response.status}: ${detail}`);
            }
            logInfo(`[background:clearRpcForTab]: Cleared RPC for tab ${tabId}`, { tabId, hostname: domain, tabUrl: url });
          } catch (err) {
            logError(`[background:clearRpcForTab]: RPC clear failed for tab ${tabId}:`, err.message, { tabId, hostname: domain, tabUrl: url });
          }
        }
      }
    } catch (e) {
      logError(`[background:clearRpcForTab]: Clear RPC failed tab ${tabId}`, e, { tabId });
    } finally {
      state.activeTabMap.delete(tabId);
      state.pendingClear.delete(tabId);
      state.cleanupQueue.delete(tabId);
      state.historyCounters.delete(tabId);
      state.historyBlockMap.delete(tabId);
      if (state.activeTabMap.size === 0) {
        if (state.mainLoopTimer) clearTimeout(state.mainLoopTimer);
        setTimeout(mainLoop, 0);
      }
    }
  });
};

// Tab Cleaning Helper Functions
const deferredCleanup = async () => {
  if (!state.cleanupQueue.size) return;

  const tabsToClean = [...state.cleanupQueue];
  state.cleanupQueue.clear();
  logInfo("[background:deferredCleanup]: Cleaning up", tabsToClean.length, "tabs:", tabsToClean.join(", "));
  for (const tabId of tabsToClean) {
    await clearRpcForTab(tabId, "deferred Cleanup");
  }
};

const markOtherTabsForCleanup = (activeId) => {
  state.activeTabMap.forEach((_, id) => {
    if (id !== activeId) state.cleanupQueue.add(id);
  });
};

// Finds the Active Tab that matches with the Parser.
const updateActiveTabMap = async (state, tabs) => {
  return activeTabMutex(async () => {
    const enabled = getEnabledParsers();
    const matchedTabsMap = new Map();

    // 1️) Match the tabs with the parser
    tabs.forEach((tab) => {
      try {
        if (!tab.url) return;

        const matched = findMatchingParsersForUrl(tab.url, enabled);
        if (matched.length === 0) return;

        const urlObj = new URL(tab.url);
        const validMatches = matched.filter((parser) => {
          try {
            const patterns = parser.urlPatterns || [];
            return patterns.some((pattern) => {
              const regex = parseUrlPattern(pattern);
              return regex.test(urlObj.pathname);
            });
          } catch (e) {
            logError(`[background:updateActiveTabMap]: Pattern error for parser ${parser.id}:`, e);
            return false;
          }
        });

        if (validMatches.length > 0) {
          matchedTabsMap.set(tab.id, { tab, matched: validMatches });
        }
      } catch (e) {
        logError("[background:updateActiveTabMap]: Tab URL parsing error:", e);
      }
    });

    if (matchedTabsMap.size === 0) return;

    const best = pickPriorityTab(matchedTabsMap);

    // 2) If there is an active tab in activeTabMap
    if (state.activeTabMap.size > 0) {
      const firstWinnerId = state.activeTabMap.keys().next().value;
      const winnerTab = tabs.find((t) => t.id === firstWinnerId);

      if (winnerTab) {
        // A tab that no longer matches any parser ranks lowest, so a priority site can take over
        const winnerMatched = matchedTabsMap.get(firstWinnerId);
        const winnerRank = winnerMatched ? getMatchedPriorityRank(winnerMatched.matched) : Infinity;

        if (winnerRank <= best.rank) {
          // If the active tab is still open, send the others to cleanup
          markOtherTabsForCleanup(firstWinnerId);
          return winnerTab;
        }

        // A higher priority activity site is open: release the old one and switch
        logInfo(
          "[background:updateActiveTabMap]: Higher priority activity site open, switching active tab:",
          best.tabId,
          "from:",
          firstWinnerId,
          "priorityRank:",
          best.rank,
          "previousRank:",
          winnerRank,
          { tabId: best.tabId },
        );
        markOtherTabsForCleanup(best.tabId);
        state.activeTabMap.clear();
      } else {
        // The active tab has been closed or released with clear-rpc
        state.activeTabMap.clear();
      }
    }

    // 3️) Choose a new active tab (activity priority decides when multiple sites are open)
    const mainTab = matchedTabsMap.get(best.tabId).tab;
    const matchedData = matchedTabsMap.get(mainTab.id);
    const bestParser = getBestPriorityParser(matchedData.matched);

    logInfo("[background:updateActiveTabMap]: New active tab selected:", mainTab.id, "parser:", bestParser?.id ?? "none", {
      tabId: mainTab.id,
      hostname: mainTab.url ? new URL(mainTab.url).hostname : null,
      parserId: bestParser?.id ?? null,
    });

    state.activeTabMap.set(mainTab.id, {
      lastUpdated: Date.now(),
      lastKey: "",
      isAudioPlaying: !!mainTab.audible,
      parserId: bestParser?.id ?? null,
    });

    // Send the other tabs to cleanup
    markOtherTabsForCleanup(mainTab.id);

    return mainTab;
  });
};

// ==== Custom Status ====
// Reads the custom status config from storage into the state cache.
const loadCustomStatusState = async () => {
  try {
    const stored = await browser.storage.local.get(["customStatusEnabled", "customStatusProfiles", "customStatusActiveProfileId"]);
    const profiles = Array.isArray(stored.customStatusProfiles) ? stored.customStatusProfiles.filter((p) => p?.id) : [];
    const profile = profiles.find((p) => p.id === stored.customStatusActiveProfileId) || null;
    state.customStatusEnabled = stored.customStatusEnabled === true && !!profile;
    state.customStatusProfile = profile;
  } catch (err) {
    logError("[background:loadCustomStatusState]: Failed to load custom status state:", err);
    state.customStatusEnabled = false;
    state.customStatusProfile = null;
  }
};

// Sends (or re-asserts) the custom status activity so it takes over Discord RPC while enabled.
const sendCustomStatusUpdate = async () => {
  if (state.rpcPaused) return false;

  try {
    if (!state.customStatusEnabled || !state.customStatusProfile?.data) return false;
    // Default mode: wait until the client identity is adopted/locked (scheduleCustomStatusSend
    // resolves it). Web-only mode has no server-side ownership, nothing to wait for.
    if (!state.webOnlyMode && !state.customStatusIdentityLocked) return false;

    const now = Date.now();
    // The server rate-limits updates per client every 2000 ms - defer within that window
    if (now - state.customStatusLastSend < 2500) {
      if (!state.customStatusSendTimer) {
        state.customStatusSendTimer = setTimeout(
          () => {
            state.customStatusSendTimer = null;
            sendCustomStatusUpdate().catch(() => {});
          },
          2500 - (now - state.customStatusLastSend),
        );
      }
      return true;
    }
    // Only send while the RPC target is reachable (Discord connected / Discord Web tab open)
    const rpcHealth = await handleIsRpcConnected();
    if (!rpcHealth?.ok) {
      logInfo("[background:sendCustomStatusUpdate]: RPC not connected, custom status send skipped", { reason: rpcHealth?.reason, webOnlyMode: state.webOnlyMode });
      return false;
    }
    state.customStatusLastSend = now;

    // The custom status rides the NORMAL /update-rpc contract: the profile is encoded into the
    // same `data` + `data.settings` shape a parser activity uses (see server buildActivity),
    // so the stock server renders it without any server-side special case.
    const cs = state.customStatusProfile.data;
    const name = String(cs.name ?? "").trim() || "Web Presence";
    const details = String(cs.details ?? "").trim();
    const statusText = String(cs.state ?? "").trim();
    const largeImage = String(cs.largeImage ?? "").trim();
    const csTypeMap = { play: "play", listen: "listen", watch: "watch" };
    const mode = csTypeMap[cs.type] ?? "listen";
    const buttons = (Array.isArray(cs.buttons) ? cs.buttons : [])
      .filter((btn) => btn?.text && String(btn.text).trim() && isValidUrl(btn.link))
      .slice(0, 2)
      .map((btn) => ({ text: truncate(String(btn.text).trim(), 32), link: String(btn.link) }));

    // statusDisplayType follows the normal flow: root storage key, defaulting to "1" (STATE)
    const { statusDisplayType } = await browser.storage.local.get("statusDisplayType");

    const payload = {
      data: {
        status: true,
        title: truncate(details, 128),
        artist: statusText ? truncate(statusText, 128) : "-1",
        source: truncate(name, 32),
        mode,
        image: "",
        link: String(cs.link ?? ""),
        buttons,
        position: 0,
        duration: 0,
        settings: {
          showArtist: true,
          showSource: true,
          showCover: false,
          customCover: !!largeImage,
          customCoverUrl: largeImage || "key-default",
          customPlaceholder: false,
          showFavIcon: false,
          showButtons: true,
          customButton1: false,
          customButton2: false,
          showTimeLeft: false,
          statusDisplayType: statusDisplayType || "1",
        },
      },
      clientId: state.customStatusClientId || "customStatus",
      timestamp: now,
    };
    state.lastRpcClientId = payload.clientId;

    if (state.webOnlyMode) {
      const rawActivity = buildActivityLocally(payload);
      const webOnlyActivity = formatForWebConnection(rawActivity);
      await sendToWebOnlyBridge({ activity: webOnlyActivity });
    } else {
      const response = await fetchWithTimeout(
        `http://localhost:${state.serverPort}/update-rpc`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        CONFIG.requestTimeout,
      );
      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        const detail = errorBody && typeof errorBody === "object" && errorBody.error ? String(errorBody.error) : "unknown";
        throw new Error(`RPC ${response.status}: ${detail}`);
      }
      await response.text();
    }

    return true;
  } catch (err) {
    logError("[background:sendCustomStatusUpdate]: Failed to send custom status:", err);
    return false;
  }
};

// Releases the Discord activity claimed by the custom status (toggle off).
const clearCustomStatus = async () => {
  // A pending capture window resolves nothing once the custom status is disabled
  if (state.customStatusCaptureTimer) {
    clearTimeout(state.customStatusCaptureTimer);
    state.customStatusCaptureTimer = null;
  }
  // Clear with the identity the custom status owns on the server, so the stock single-client
  // rule accepts the clear immediately and the media tab (same "tab_<id>" id) can resume.
  const clientId = state.customStatusClientId || "customStatus";
  try {
    state.customStatusLastSend = 0;
    if (state.customStatusSendTimer) {
      clearTimeout(state.customStatusSendTimer);
      state.customStatusSendTimer = null;
    }
    if (state.webOnlyMode) {
      await sendToWebOnlyBridge({ activity: null });
    } else {
      await fetchWithTimeout(
        `http://localhost:${state.serverPort}/clear-rpc`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId }),
        },
        CONFIG.requestTimeout,
      );
    }
    logInfo("[background:clearCustomStatus]: Custom status activity cleared", { clientId, webOnlyMode: state.webOnlyMode });
    return true;
  } catch (err) {
    logError("[background:clearCustomStatus]: Failed to clear custom status:", err);
    return false;
  } finally {
    // Reset the adopted identity so a later enable re-adopts the then-current owner
    state.customStatusClientId = null;
    state.customStatusIdentityLocked = false;
  }
};

const clearAllRpcActivity = async () => {
  if (state.customStatusEnabled) {
    await clearCustomStatus();
    return;
  }
  if (state.webOnlyMode) {
    await sendToWebOnlyBridge({ activity: null });
    return;
  }

  const clientId = state.lastRpcClientId;
  if (!clientId) {
    logInfo("[background:clearAllRpcActivity]: No RPC client to clear");
    return;
  }

  try {
    const response = await fetchWithTimeout(
      `http://localhost:${state.serverPort}/clear-rpc`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId }),
      },
      CONFIG.requestTimeout,
    );
    const body = await response.json().catch(() => ({}));
    if (typeof response.ok === "boolean" && !response.ok) {
      throw new Error(`HTTP ${response.status}: ${body?.error || "unknown"}`);
    }
    if (body?.ignored === true) {
      logInfo("[background:clearAllRpcActivity]: Server ignored clear - another client owns the activity", { clientId });
      return;
    }
    logInfo("[background:clearAllRpcActivity]: Activity cleared", { clientId });
  } catch (err) {
    logError("[background:clearAllRpcActivity]: Failed to clear activity:", err);
  }
};

// The activity provider marks the presence stale unless it is refreshed at least every ~10s.
// A self-managed interval keeps the re-assert cadence independent of content-script heartbeats.
const CUSTOM_STATUS_SEND_INTERVAL_MS = 10000;
const startCustomStatusInterval = () => {
  if (state.customStatusSendInterval) return;
  state.customStatusSendInterval = setInterval(() => {
    if (!state.customStatusEnabled) {
      stopCustomStatusInterval();
      return;
    }
    sendCustomStatusUpdate();
  }, CUSTOM_STATUS_SEND_INTERVAL_MS);
};

const stopCustomStatusInterval = () => {
  if (state.customStatusSendInterval) {
    clearInterval(state.customStatusSendInterval);
    state.customStatusSendInterval = null;
  }
};

// Window during which a media tab update can be adopted as the custom status client identity.
const CUSTOM_STATUS_CAPTURE_WINDOW_MS = 6000;

// The freshest media reporter so far - the best guess for the client the server currently owns.
const adoptRecentMediaClientId = () => {
  let recent = null;
  for (const [tabId, tabData] of state.activeTabMap.entries()) {
    if (!recent || (tabData.lastUpdated ?? 0) > recent.lastUpdated) recent = { tabId, lastUpdated: tabData.lastUpdated ?? 0 };
  }
  return recent ? `tab_${recent.tabId}` : null;
};

// Sends the custom status, deferring it first when the client identity still needs adoption:
// enabled while a media client is the fresh owner on the server, a "customStatus" id would be
// silently ignored for up to 30s (stuck old activity). Adopting the owner's id avoids that.
const scheduleCustomStatusSend = () => {
  // Web-only mode has no server-side client ownership - nothing to adopt, send as usual
  if (state.webOnlyMode) {
    sendCustomStatusUpdate();
    return;
  }
  if (state.customStatusIdentityLocked) {
    sendCustomStatusUpdate();
    return;
  }
  if (state.customStatusCaptureTimer) return;
  state.customStatusCaptureTimer = setTimeout(() => {
    state.customStatusCaptureTimer = null;
    if (!state.customStatusEnabled) return;
    if (!state.customStatusIdentityLocked) {
      // No media reported within the window (nothing playing): the sentinel identity is
      // accepted only once the previous owner goes stale, so takeover may idle up to 30s.
      state.customStatusClientId = adoptRecentMediaClientId() || "customStatus";
      state.customStatusIdentityLocked = true;
    }
    sendCustomStatusUpdate().catch(() => {});
  }, CUSTOM_STATUS_CAPTURE_WINDOW_MS);
};

// RPC Update
const updateRpc = async (data, tabId) => {
  if (state.rpcPaused) {
    logInfo(`[background:updateRpc]: RPC rpc pause enabled, update suppressed`, { tabId });
    return;
  }
  // While the custom status is enabled it owns Discord RPC entirely - other activities are suppressed
  if (state.customStatusEnabled) {
    adoptPendingClientId(tabId);
    logInfo(`[background:updateRpc]: Custom status enabled, tab update suppressed`, { tabId });
    return;
  }
  try {
    await browser.tabs.get(tabId);
  } catch (err) {
    logInfo(`[background:updateRpc]: tab ${tabId} not found in browser, aborting`, { tabId });
    return;
  }

  const existing = state.pendingFetches.get(tabId);
  if (existing) existing.abort();

  const controller = new AbortController();
  state.pendingFetches.set(tabId, controller);

  try {
    const base = state.activeTabMap.get(tabId);
    let parserId = base?.parserId;

    if (!parserId) {
      try {
        const tab = await browser.tabs.get(tabId);
        if (tab.url) {
          const url = new URL(tab.url);
          const hostname = url.hostname.replace(/^www\./, "");
          const exactMatch = state.parserList.find((parser) => {
            try {
              const domains = Array.isArray(parser.domain) ? parser.domain : [parser.domain];
              return domains.some((d) => isDomainMatch(d, hostname));
            } catch (e) {
              logError("[background:updateRpc]: Domain match error:", e);
              return false;
            }
          });

          if (exactMatch) {
            parserId = exactMatch.id;
            logInfo(`[background:updateRpc]: Found exact parser match: ${hostname} -> ${parserId}`, { tabId, hostname, parserId });
          }
        }
      } catch (e) {
        logError("[background:updateRpc]: Error finding correct parser:", e);
      }
    }

    const parserSettings = await getParserSettings(parserId);
    const defaultParserSettings = Object.fromEntries(Object.entries(DEFAULT_PARSER_OPTIONS).map(([key, option]) => [key, option.value]));
    const activitySettings = {
      ...(defaultParserSettings && typeof defaultParserSettings === "object" ? defaultParserSettings : {}),
      ...(parserSettings && typeof parserSettings === "object" ? parserSettings : {}),
    };

    const payload = {
      data: {
        ...data,
        status: !!(base?.isAudioPlaying || data.isPlaying),
        settings: activitySettings,
      },
      clientId: `tab_${tabId}`,
      timestamp: Date.now(),
    };
    state.lastRpcClientId = payload.clientId;

    if (state.webOnlyMode) {
      const rawActivity = buildActivityLocally(payload);
      const webOnlyActivity = formatForWebConnection(rawActivity);
      await sendToWebOnlyBridge({ activity: webOnlyActivity });
    } else {
      const response = await fetchWithTimeout(
        `http://localhost:${state.serverPort}/update-rpc`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
        CONFIG.requestTimeout,
      );
      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        const detail = errorBody && typeof errorBody === "object" && errorBody.error ? String(errorBody.error) : "unknown";
        throw new Error(`RPC ${response.status}: ${detail}`);
      }
      await response.text();
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      logError(`[background:updateRpc]: Update RPC failed for tab ${tabId}:`, err, { tabId });
    }
    throw err;
  } finally {
    if (state.pendingFetches.get(tabId) === controller) {
      state.pendingFetches.delete(tabId);
    }
  }
};

// Adopts the reporting tab's client identity while the custom status has not locked one yet.
// The server ignores clients other than its current fresh owner, so the custom status must
// ride the owning media client id ("tab_<id>") to take over without being rejected.
const adoptPendingClientId = (tabId) => {
  if (!state.customStatusIdentityLocked && state.activeTabMap.has(tabId)) state.customStatusClientId = `tab_${tabId}`;
};

// Schedule RPC Update - It is used on the backgroundListeners.js SetupListeners side.
const scheduleRpcUpdate = (data, tabId) => {
  if (state.rpcPaused) return;
  if (state.customStatusEnabled) {
    adoptPendingClientId(tabId);
    logInfo(`[background:scheduleRpcUpdate]: Custom status enabled, tab update suppressed`, { tabId });
    return;
  }
  if (state.pendingClear.has(tabId)) {
    logInfo(`[background:scheduleRpcUpdate]: tab ${tabId} is being cleared, skipping`, { tabId });
    return;
  }

  if (!state.activeTabMap.has(tabId)) {
    logInfo(`[background:scheduleRpcUpdate]: tab ${tabId} not in activeTabMap, skipping`, { tabId });
    return;
  }

  const current = state.pendingUpdates.get(tabId);
  if (current?.timeout) clearTimeout(current.timeout);

  const timeout = setTimeout(() => {
    if (state.pendingClear.has(tabId)) {
      logInfo(`[background:scheduleRpcUpdate]: tab ${tabId} cleared during wait, aborting update`, { tabId });
      state.pendingUpdates.delete(tabId);
      return;
    }

    if (!state.activeTabMap.has(tabId)) {
      logInfo(`[background:scheduleRpcUpdate]: tab ${tabId} removed during wait, aborting update`, { tabId });
      state.pendingUpdates.delete(tabId);
      return;
    }

    state.pendingUpdates.delete(tabId);
    updateRpc(data, tabId).catch(() => {});
  }, 500);

  state.pendingUpdates.set(tabId, { timeout, data });
};

// Checks the Active Tab. Pings tab content scripts for their last parsed activity.
async function safePingTab(tabId) {
  try {
    const res = await browser.tabs.sendMessage(tabId, { type: "PING_FOR_DATA" });
    if (res?.title && res?.artist) {
      return res;
    }
    return null;
  } catch {
    return null;
  }
}

// Processes tab data
const processTab = async (tabId, tabData) => {
  if (!state.activeTabMap.has(tabId)) return;

  const now = Date.now();
  if (!tabData.lastUpdated) return;
  if (now - tabData.lastUpdated < CONFIG.activeInterval) return;

  if (now - tabData.lastUpdated > CONFIG.stuckThreshold) {
    const rpcHealth = await handleIsRpcConnected();
    if (!rpcHealth?.ok) {
      logInfo(`[background:processTab]: Tab ${tabId} is stale but RPC is not connected, skipping clear`, { tabId });
      return;
    }
    logInfo(`[background:processTab]: Tab ${tabId} data is stale, clearing RPC`, { tabId });
    await clearRpcForTab(tabId, "tab data is stale");
  }
};

// Main Loop
const mainLoop = async () => {
  if (state.isLoopRunning) {
    logInfo("[background:mainLoop]: Main loop already running, skipping");
    return;
  }

  state.isLoopRunning = true;
  const now = Date.now();

  // Minimum interval check
  if (now - state.lastLoopTime < CONFIG.activeInterval) {
    state.isLoopRunning = false;
    return;
  }

  try {
    const audibleTabs = await browser.tabs.query({ audible: true });

    let tabs = audibleTabs;
    const trackedIds = [...state.activeTabMap.keys()];
    const extraTabs = (await Promise.all(trackedIds.filter((id) => !audibleTabs.some((t) => t.id === id)).map((id) => browser.tabs.get(id).catch(() => null)))).filter(
      (t) => t !== null,
    );
    tabs = [...audibleTabs, ...extraTabs];

    if (!tabs.length) {
      await deferredCleanup();
      return;
    }

    const matched = await updateActiveTabMap(state, tabs);

    if (matched) {
      const tabData = state.activeTabMap.get(matched.id);
      if (tabData) {
        await processTab(matched.id, tabData);
      }
    }

    const currentIds = tabs.map((t) => t.id);
    for (const id of state.activeTabMap.keys()) {
      if (!currentIds.includes(id)) {
        state.cleanupQueue.add(id);
      }
    }

    await deferredCleanup();
  } catch (e) {
    logError("[background:mainLoop]: Main Loop Error", e);
  } finally {
    state.lastLoopTime = Date.now();
    state.isLoopRunning = false;

    if (state.mainLoopTimer) {
      clearTimeout(state.mainLoopTimer);
    }

    state.mainLoopTimer = setTimeout(mainLoop, CONFIG.activeInterval);
  }
};

// Keep Alive
const KEEP_ALIVE_PORT_NAME = "wp-keepalive";
const keepAlivePorts = new Map();
const activeLocks = new Map();

const keepAliveBackground = () => {
  if (typeof browser !== "undefined" && browser.alarms) {
    browser.alarms.create("keepAliveServiceWorker", {
      periodInMinutes: 1,
    });

    browser.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === "keepAliveServiceWorker") {
        for (const [tabId, port] of keepAlivePorts) {
          try {
            port.postMessage({ type: "ping" });
          } catch {}
        }

        // Re-assert the custom status periodically so it survives server restarts or presence resets
        (async () => {
          await loadCustomStatusState();
          if (state.customStatusEnabled) await sendCustomStatusUpdate();
        })().catch((err) => logError("[background:keepAlive]: Custom status re-assert failed:", err));
      }
    });
  }
};

const handleKeepAliveConnect = (port) => {
  if (port.name !== KEEP_ALIVE_PORT_NAME) return;
  if (port.sender?.id !== browser.runtime.id) return;

  const tabId = port.sender?.tab?.id;
  if (!Number.isInteger(tabId) || tabId < 0 || (port.sender.frameId ?? 0) !== 0) {
    port.disconnect();
    return;
  }

  const oldPort = keepAlivePorts.get(tabId);
  if (oldPort) {
    try {
      oldPort.disconnect();
    } catch {}
  }

  keepAlivePorts.set(tabId, port);
  logInfo(`[background:keepAlive]: Tab ${tabId} connected`, { tabId });

  const handleMessage = async (msg) => {
    switch (msg?.type) {
      case "init":
        await setTabAutoDiscardable(tabId, false, "init");
        startLock(tabId);
        break;

      case "heartbeat":
        if (msg.mainActive === false) {
          logInfo(`[background:keepAlive]: Tab ${tabId} heartbeat reports override inactive`, { tabId });
        }
        // Piggy-back a custom status re-assert: heartbeats arrive every ~16s, well within the
        // server's inactivity window, so the custom status stays alive without dedicated timers.
        if (state.customStatusEnabled) await sendCustomStatusUpdate();
        break;
    }
  };

  port.onMessage.addListener((msg) => {
    handleMessage(msg).catch((err) => logError(`[background:keepAlive]: message handling failed for tab ${tabId}:`, err, { tabId }));
  });

  port.onDisconnect.addListener(() => {
    void browser.runtime.lastError;
    if (keepAlivePorts.get(tabId) === port) {
      keepAlivePorts.delete(tabId);
      stopLock(tabId);
      setTabAutoDiscardable(tabId, true, "disconnect");
      logInfo(`[background:keepAlive]: Tab ${tabId} disconnected`, { tabId });
    }
  });
};

const startLock = (tabId) => {
  if (activeLocks.has(tabId)) return;

  if (!navigator.locks) {
    logError("[background:keepAlive]: The Web Locks API is not supported in this environment.");
    return;
  }

  const controller = new AbortController();
  activeLocks.set(tabId, controller);

  const lockName = `wp-keepalive-lock-${tabId}`;

  navigator.locks
    .request(lockName, { signal: controller.signal }, async () => {
      logInfo(`[background:keepAlive]: Lock acquired for tab ${tabId}`, { tabId });
      return new Promise((resolve) => {
        controller.signal.addEventListener("abort", () => {
          logInfo(`[background:keepAlive]: Lock released for tab ${tabId}`, { tabId });
          resolve();
        });
      });
    })
    .catch((err) => {
      if (err.name !== "AbortError") {
        logError(`[background:keepAlive]: Lock error for tab ${tabId}:`, err, { tabId });
      }
    });
};

const stopLock = (tabId) => {
  const controller = activeLocks.get(tabId);
  if (controller) {
    controller.abort();
    activeLocks.delete(tabId);
  }
};

const setTabAutoDiscardable = async (tabId, discardable, reason = "") => {
  let tab;
  try {
    tab = await browser.tabs.get(tabId);

    if (typeof tab.autoDiscardable !== "undefined" && tab.autoDiscardable === discardable) {
      return;
    }

    await browser.tabs.update(tabId, { autoDiscardable: discardable });
    logInfo(`[background:keepAlive][${reason}]: Tab ${tabId} autoDiscardable set to ${discardable}`, {
      tabId,
      hostname: tab?.url ? new URL(tab.url).hostname : null,
      tabUrl: tab?.url ?? null,
    });
  } catch (err) {
    if (err.message && err.message.includes("Invalid tab ID")) {
      return;
    }
    logError(`[background:keepAlive][${reason}]: Failed to set autoDiscardable for tab ${tabId}:`, err, {
      tabId,
      hostname: tab?.url ? new URL(tab.url).hostname : null,
      tabUrl: tab?.url ?? null,
    });
  }
};

function buildActivityLocally(payload) {
  const data = payload.data || {};

  const dataTitle = String(data.title ?? "").trim();
  const rawArtist = String(data.artist ?? "").trim();
  const artistIsIntentionallyEmpty = !rawArtist || rawArtist === "-1";
  let dataArtist = artistIsIntentionallyEmpty ? "" : rawArtist;
  const dataImage = String(data.image ?? "").trim();
  const dataSource = String(data.source ?? "").trim();
  const dataLink = String(data.link ?? "").trim();

  if (!dataArtist && dataSource) dataArtist = dataSource;

  const activitySettings = data.settings;

  // FavIcon
  let favIcon = null;
  const showSmallIcon = Boolean(activitySettings.showFavIcon);
  if (showSmallIcon && dataLink) {
    try {
      const { hostname } = new URL(dataLink);
      favIcon = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`;
    } catch {
      // invalid URL - favIcon stays null
    }
  }

  const shouldShowArtist = activitySettings.showArtist;
  const shouldShowSource = activitySettings.showSource;
  const isPlay = data.mode === "play";
  const isWatch = data.mode === "watch";

  const activity = {
    application_id: "1366752683628957767",
    name: (shouldShowSource && dataSource ? dataSource : shouldShowArtist && dataArtist ? dataArtist : "") || "Web Presence",
    details: dataTitle,
    state: shouldShowArtist ? dataArtist : dataSource,
    type: isPlay ? 0 : isWatch ? 3 : 2,
    instance: false,
  };

  // Status Display Type
  activity.statusDisplayType = activitySettings.statusDisplayType;

  // Large image
  if (activitySettings.customCover && activitySettings.customCoverUrl) {
    activity.largeImageKey = String(activitySettings.customCoverUrl);
  } else if (activitySettings.showCover && dataImage) {
    activity.largeImageKey = dataImage;
  } else if (activitySettings.customPlaceholder && activitySettings.customPlaceholderUrl) {
    activity.largeImageKey = String(activitySettings.customPlaceholderUrl);
  } else {
    activity.largeImageKey = "key-default";
  }

  // Ensure largeImageKey does not exceed Discord's 300-character limit.
  if (activity.largeImageKey.length > 300) {
    activity.largeImageKey = "key-default";
  }

  // Large image text
  if (!artistIsIntentionallyEmpty && activitySettings.showSource && activitySettings.showArtist) {
    activity.largeImageText = dataSource;
  }

  // Small image
  if (!artistIsIntentionallyEmpty && favIcon) {
    activity.smallImageKey = favIcon;
    activity.smallImageText = dataSource;
    activity.largeImageText = "";
  }

  // Buttons
  const existingButtons = Array.isArray(data.buttons) ? data.buttons.filter((btn) => btn?.text && String(btn.text).trim() && isValidUrl(btn.link)) : [];

  const customButtons = [
    activitySettings.customButton1 && activitySettings.customButton1Text?.trim() && isValidUrl(activitySettings.customButton1Link)
      ? { text: activitySettings.customButton1Text, link: activitySettings.customButton1Link }
      : null,
    activitySettings.customButton2 && activitySettings.customButton2Text?.trim() && isValidUrl(activitySettings.customButton2Link)
      ? { text: activitySettings.customButton2Text, link: activitySettings.customButton2Link }
      : null,
  ];

  let mergedButtons;
  if (existingButtons.length === 0) {
    mergedButtons = customButtons.filter(Boolean);
  } else if (existingButtons.length === 1) {
    const firstCustom = customButtons.find(Boolean);
    mergedButtons = firstCustom ? [existingButtons[0], firstCustom] : existingButtons;
  } else {
    mergedButtons = [customButtons[0] ?? existingButtons[0], customButtons[1] ?? existingButtons[1]];
  }

  if (activitySettings.showButtons) {
    const validButtons = mergedButtons
      .filter((btn) => btn?.text && String(btn.text).trim() && isValidUrl(btn.link))
      .slice(0, 2)
      .map((btn) => ({ label: truncate(btn.text, 32), url: String(btn.link) }));

    const sourceButton = isValidUrl(dataLink) ? { label: truncate(`Open on ${dataSource || "Source"}`, 32), url: dataLink } : null;

    if (validButtons.length === 2) {
      activity.buttons = validButtons;
    } else if (validButtons.length === 1 && sourceButton) {
      activity.buttons = [validButtons[0], sourceButton];
    } else if (validButtons.length === 1) {
      activity.buttons = validButtons;
    } else if (sourceButton) {
      activity.buttons = [sourceButton];
    }

    if (isValidUrl(dataLink)) {
      activity.detailsUrl = dataLink;
      activity.largeImageUrl = dataLink;
      activity.smallImageUrl = dataLink;
    }
  }

  // Timestamps
  const position = Number(data.position) || 0;
  const duration = Number(data.duration) || 0;
  if (duration > 0) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    activity.startTimestamp = nowSeconds - position;
    if (activitySettings.showTimeLeft) {
      activity.endTimestamp = nowSeconds + (duration - position);
    }
  }

  return activity;
}

function formatForWebConnection(activity) {
  const assets = {};

  if (activity.largeImageKey) {
    assets.large_image = activity.largeImageKey;
    assets.large_url = activity.largeImageUrl;
  }
  if (activity.largeImageText) {
    assets.large_text = activity.largeImageText;
  }
  if (activity.smallImageKey) {
    assets.small_image = activity.smallImageKey;
    assets.small_url = activity.smallImageUrl;
  }
  if (activity.smallImageText) {
    assets.small_text = activity.smallImageText;
  }

  const webActivity = {
    application_id: activity.application_id,
    name: activity.name,
    details: activity.details,
    details_url: activity.detailsUrl,
    state: activity.state,
    type: activity.type,
    status_display_type: Number(activity.statusDisplayType),
    instance: activity.instance ?? false,
  };

  if (Object.keys(assets).length) {
    webActivity.assets = assets;
  }

  if (activity.startTimestamp) {
    webActivity.timestamps = { start: activity.startTimestamp * 1000 };
    if (activity.endTimestamp) {
      webActivity.timestamps.end = activity.endTimestamp * 1000;
    }
  }

  if (activity.buttons?.length) {
    webActivity.buttons = activity.buttons.map((b) => b.label ?? b);
    const urls = activity.buttons.map((b) => b.url ?? "");
    if (urls.some((u) => u)) {
      webActivity.metadata = { button_urls: urls };
    }
  }

  return webActivity;
}

async function sendToWebOnlyBridge(payload) {
  const discordTabs = await browser.tabs.query({
    url: ["https://discord.com/*"],
  });

  if (!discordTabs.length) {
    logInfo("[background:sendToWebOnlyBridge] No Discord tabs found");
    return;
  }

  for (const tab of discordTabs) {
    browser.tabs
      .sendMessage(tab.id, {
        type: "FORWARD_TO_MAIN",
        payload,
      })
      .catch((err) => logError(`[background:sendToWebOnlyBridge] Tab ${tab.id}:`, err.message, { tabId: tab.id }));
  }
}

// Start KeepAlive
browser.runtime.onConnect.addListener(handleKeepAliveConnect);
keepAliveBackground();

// Setup Iframe Listeners
setupIframeListeners();

// Start
const init = async () => {
  logInfo("[background:init]: Extension initializing");

  const storageData = await browser.storage.local.get(["serverPort", "webOnlyMode", "discordWebPort", "activityPriority", "rpcPaused", "historyRecordingEnabled"]);
  if (storageData.serverPort !== undefined) state.serverPort = storageData.serverPort;
  if (storageData.webOnlyMode !== undefined) state.webOnlyMode = storageData.webOnlyMode;
  if (storageData.discordWebPort !== undefined) state.discordWebPort = storageData.discordWebPort;
  if (Array.isArray(storageData.activityPriority)) state.activityPriority = storageData.activityPriority;
  if (storageData.rpcPaused === true) state.rpcPaused = true;
  syncPauseBadge(state.rpcPaused);
  if (storageData.historyRecordingEnabled === false) state.historyRecordingEnabled = false;

  // Restore the custom status state and re-assert its activity if enabled
  await loadCustomStatusState();
  if (state.customStatusEnabled) {
    // First send waits for client identity adoption, then re-asserts on the ~10s cadence
    // the activity provider expects, independent of heartbeats
    startCustomStatusInterval();
    scheduleCustomStatusSend();
  }

  // Restore the Last.fm scrobbling config
  await loadLastFmState();

  setupListeners();
  await debugLogCleanup();
  await parserReady();
  await scriptManager.registerAllScripts();

  logInfo("[background:init]: Scripts registered, setting up store");
  await storeService.setupUpdateAlarm();
  await storeService.checkRepoUpdates();
  await teSetupTranslationLocalesAlarm();
  await handlePendingTabReload();

  logInfo("[background:init]: Init complete, starting main loop");
  await mainLoop();
};

init();
