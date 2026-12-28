// Section Manager
const sectionManager = {
  currentSection: "main",
  listeners: {},

  init() {
    this.setupEventListeners();
  },

  setupEventListeners() {
    const historyToggleBtn = document.getElementById("historyToggle");
    const historyStatsToggleBtn = document.getElementById("historyStatsToggle");
    const settingsToggleBtn = document.getElementById("settingsToggle");

    // Add SVG icons
    historyToggleBtn.appendChild(createSVG(svg_paths.historyIconPaths));
    historyStatsToggleBtn.appendChild(createSVG(svg_paths.historyStatsIconPaths));
    settingsToggleBtn.appendChild(createSVG(svg_paths.gearIconPaths));

    // Lock button functionality to prevent multiple clicks while processing
    const withLock = (btn, fn) => {
      let locked = false;
      return async () => {
        if (locked) return;
        locked = true;
        btn.disabled = true;
        try {
          await fn();
        } finally {
          locked = false;
          btn.disabled = false;
        }
      };
    };

    // History toggle
    this.listeners.historyToggle = withLock(historyToggleBtn, async () => {
      if (this.currentSection === "main") {
        await this.switchTo("history");
      } else {
        await this.switchTo("main");
      }
    });

    // Stats toggle
    this.listeners.statsToggle = withLock(historyStatsToggleBtn, async () => {
      await this.switchTo("stats");
    });

    // Settings toggle
    this.listeners.settingsToggle = withLock(settingsToggleBtn, async () => {
      if (this.currentSection === "settings") {
        await this.switchTo("main");
      } else {
        await this.switchTo("settings");
      }
    });

    historyToggleBtn.addEventListener("click", this.listeners.historyToggle);
    historyStatsToggleBtn.addEventListener("click", this.listeners.statsToggle);
    settingsToggleBtn.addEventListener("click", this.listeners.settingsToggle);
    initNewDots();
  },

  _transitioning: false,

  async switchTo(sectionName) {
    if (this.currentSection === sectionName) return;
    if (this._transitioning) return;
    this._transitioning = true;
    const overlayTarget = document.querySelector(".content");
    const removeLoadingOverlay = showPageLoadingOverlay(overlayTarget);
    try {
      const prevSection = this.currentSection;
      this.currentSection = sectionName;
      document.body.dataset.section = sectionName;
      this.updateHeader(sectionName);
      await this.handleSectionTransition(sectionName, prevSection);
    } finally {
      this._transitioning = false;
      applyTranslations();
      initNewDots();
      removeLoadingOverlay();
    }
  },

  updateHeader(sectionName) {
    const titleEl = document.querySelector('#mainHeader > span[data-role="title"]');
    const historyToggleBtn = document.getElementById("historyToggle");

    const titles = {
      main: "Web Presence",
      history: i18n.t("header.history"),
      stats: i18n.t("common.musicStats"),
      settings: i18n.t("common.settings"),
    };

    if (titleEl) titleEl.textContent = titles[sectionName];

    // Update icon
    historyToggleBtn.innerHTML = "";
    if (sectionName === "main") {
      historyToggleBtn.appendChild(createSVG(svg_paths.historyIconPaths));
      historyToggleBtn.dataset.i18n = "header.history";
    } else {
      historyToggleBtn.appendChild(createSVG(svg_paths.backIconPaths));
      historyToggleBtn.dataset.i18n = "common.back";
    }
  },

  async handleSectionTransition(newSection, prevSection) {
    // Clear the search boxes
    if (newSection === "main") {
      document.querySelector("#searchBox").value = "";
      document.querySelector("#historySearchBox").value = "";
    }

    // Clear Sections
    const historyPanel = document.getElementById("historyStatsPanel");
    const datePicker = document.querySelector(".date-range-picker");
    const filterMenu = document.getElementById("historyFilterMenu");
    filterMenu.classList.remove("open");
    filterMenu.style.height = "0";
    historyPanel.classList.remove("custom");
    historyPanel.style.minHeight = "";
    datePicker.style.display = "none";
    if (prevSection === "stats" || newSection === "stats") {
      resetStatsDropdown();
    }
    document.body.classList.remove("parser-options-open");

    // Section-specific Operations
    switch (newSection) {
      case "main":
        historyState.isFiltering = false;
        historyState.selectedSources.clear();
        historyState.sourceMenuBuilt = false;
        historyState.activeMode = "all";
        document.querySelectorAll("#historyModeSwitch button").forEach((b) => b.classList.toggle("active", b.dataset.mode === "all"));
        parserFilterState.selectedCategories.clear();
        parserFilterState.selectedTags.clear();
        parserTagFilterResetBtn?.classList.remove("filter-active");
        exitCleaningMode();
        await renderList();
        filterList();
        await activateSimpleBar("siteList");
        await destroyOtherSimpleBars("siteList");
        break;

      case "history":
        historyFilterResetBtn?.classList.remove("filter-active");
        await renderHistory();
        await activateSimpleBar("historyPanel");
        await destroyOtherSimpleBars("historyPanel");
        activateHistoryScroll();
        break;

      case "stats": {
        initStatsDropdown();
        statsModule.init();
        const res = await sendAction("loadHistory");
        historyState.fullHistory = res?.data ?? [];

        if (res?.ok === false) {
          const note = Object.assign(document.createElement("i"), { className: "popup-load-note", textContent: i18n.t("history.loadFailed") });
          document.getElementById("historyStatsPanel")?.prepend(note);
        }

        await renderTopStats(historyState.fullHistory, "day");
        await activateSimpleBar("historyStatsPanel");
        break;
      }

      case "settings":
        exitCleaningMode();
        await renderSettings();
        await activateSimpleBar("settingsPanel");
        await destroyOtherSimpleBars("settingsPanel");
        break;
    }
  },
};

// Light periodic refresh for the connection banner and library badge dot only.
let _popupRefreshBusy = false;
let _bannerDismissed = false;
let _pauseRPCBannerDismissed = false;
let _pauseRPCToggle = null;

function syncPauseRPCToggle(enabled) {
  if (!_pauseRPCToggle) return;
  _pauseRPCToggle.classList.toggle("active", !enabled);
  const label = i18n.t(enabled ? "popup.pauseRPCActive" : "popup.pauseRPCDisable");
  _pauseRPCToggle.title = label;
  _pauseRPCToggle.setAttribute("aria-label", label);
}

function setupPauseRPCToggle() {
  const title = document.querySelector('#mainHeader > span[data-role="title"]');
  if (!title || _pauseRPCToggle) return;

  const btn = document.getElementById("PauseRPCToggle");
  btn.className = "icon-btn popup-pause-rpc-toggle";
  btn.appendChild(createSVG(svg_paths.powerIconPaths));

  btn.addEventListener("click", async () => {
    const { rpcPaused = false } = await browser.storage.local.get("rpcPaused").catch(() => ({}));
    if (!rpcPaused) {
      const confirmed = await showConfirm("", {
        type: "warn",
        heading: i18n.t("settings.rpcCommunication.disableHeading"),
        body: i18n.t("settings.rpcCommunication.disableBody"),
        labelOk: i18n.t("common.confirm"),
        labelCancel: i18n.t("common.cancel"),
      });
      if (!confirmed) return;
    }
    try {
      await browser.storage.local.set({ rpcPaused: !rpcPaused });
      syncPauseRPCToggle(!rpcPaused);
    } catch (err) {
      logError("[popup]: Failed to toggle RPC rpc pause:", err);
      await showAlert(i18n.t("common.error"), err?.message ?? "", "danger").catch(() => {});
    }
  });

  _pauseRPCToggle = btn;
  syncPauseRPCToggle(false);
}

async function refreshPopupState(connectionMode) {
  if (_popupRefreshBusy) return;
  _popupRefreshBusy = true;
  try {
    // Bridge connection banner
    try {
      const rpcHealth = _bannerDismissed ? null : await browser.runtime.sendMessage({ type: "IS_RPC_CONNECTED" });
      const wantBanner = !_bannerDismissed && rpcHealth?.ok !== true;

      // Banner key per mode: web-only (Discord tab missing), bridge missing, Discord disconnected.
      let bannerKey = null;
      if (wantBanner) {
        if (connectionMode === "web-only") {
          bannerKey = "popup.bridgeDisconnectedWebOnly";
        } else if (rpcHealth?.bridgeFound === false) {
          bannerKey = "popup.bridgeNotFound";
        } else {
          bannerKey = "popup.discordNotConnected";
        }
      }

      const banner = document.querySelector(".popup-connection-banner");

      if (!wantBanner && banner) {
        banner.remove();
      } else if (wantBanner && !banner) {
        const newBanner = document.createElement("div");
        newBanner.className = "popup-connection-banner";

        const text = document.createElement("span");
        text.className = "popup-connection-banner-text";
        text.textContent = i18n.t(bannerKey);

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "popup-connection-banner-close";
        closeBtn.appendChild(createSVG(svg_paths.crossIconPaths));
        closeBtn.setAttribute("aria-label", i18n.t("common.close"));
        closeBtn.addEventListener("click", () => {
          _bannerDismissed = true;
          newBanner.remove();
        });

        newBanner.append(text, closeBtn);
        text.dataset.i18n = bannerKey;
        document.body.prepend(newBanner);
      } else if (wantBanner && banner) {
        const text = banner.querySelector(".popup-connection-banner-text");
        if (text && text.dataset.i18n !== bannerKey) {
          text.textContent = i18n.t(bannerKey);
          text.dataset.i18n = bannerKey;
        }
      }
    } catch (refreshError) {
      logWarn("[popup]: Bridge status refresh failed:", refreshError);
    }

    // rpc pause reminder banner
    try {
      const { rpcPaused = false } = await browser.storage.local.get("rpcPaused");
      syncPauseRPCToggle(rpcPaused === true);
      if (!rpcPaused) _pauseRPCBannerDismissed = false;
      const wantKillBanner = rpcPaused === true && !_pauseRPCBannerDismissed;
      const killBanner = document.querySelector(".popup-pause-rpc-banner");

      if (!wantKillBanner && killBanner) {
        killBanner.remove();
      } else if (wantKillBanner && !killBanner) {
        const newBanner = document.createElement("div");
        newBanner.className = "popup-pause-rpc-banner";

        const text = document.createElement("span");
        text.className = "popup-connection-banner-text";
        text.textContent = i18n.t("popup.pauseRPCAlert");

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "popup-connection-banner-close popup-pause-rpc-banner-close";
        closeBtn.appendChild(createSVG(svg_paths.crossIconPaths));
        closeBtn.setAttribute("aria-label", i18n.t("common.close"));
        closeBtn.addEventListener("click", () => {
          _pauseRPCBannerDismissed = true;
          newBanner.remove();
        });

        newBanner.append(text, closeBtn);
        document.body.prepend(newBanner);
      }
    } catch (bannerError) {
      logWarn("[popup]: rpc pause banner refresh failed:", bannerError);
    }

    // Custom status banner
    try {
      const { customStatusEnabled = false } = await browser.storage.local.get("customStatusEnabled");
      const existingCsBanner = document.querySelector(".popup-customstatus-banner");
      if (customStatusEnabled) {
        if (!existingCsBanner) {
          const newCsBanner = document.createElement("div");
          newCsBanner.className = "popup-customstatus-banner";

          const text = document.createElement("span");
          text.className = "popup-customstatus-banner-text";
          text.textContent = i18n.t("popup.customStatusActive");
          newCsBanner.appendChild(text);

          // Clicking the banner opens the custom status settings page
          newCsBanner.addEventListener("click", async () => {
            await openSettingsPage("customstatus");
          });

          // The custom status banner always sits at the very top of the popup
          const connectionBanner = document.querySelector(".popup-connection-banner");
          if (connectionBanner) {
            document.body.insertBefore(newCsBanner, connectionBanner);
          } else {
            document.body.prepend(newCsBanner);
          }
        }
        const connBanner = document.querySelector(".popup-connection-banner");
        if (connBanner) connBanner.style.marginTop = "10px";
      } else if (existingCsBanner) {
        existingCsBanner.remove();
      }
    } catch (bannerError) {
      logWarn("[popup]: Custom status banner refresh failed:", bannerError);
    }

    // Library badge dot (new store scripts)
    try {
      const { storeNewScriptIds = [], storeNewScriptNotification = true } = await browser.storage.local.get(["storeNewScriptIds", "storeNewScriptNotification"]);
      const btnStore = document.getElementById("openLibraryBtn");
      const existingDot = btnStore?.querySelector(".library-badge-dot");
      const wantDot = storeNewScriptNotification && storeNewScriptIds.length > 0;

      if (wantDot && !existingDot && btnStore) {
        const dot = document.createElement("span");
        dot.className = "library-badge-dot";
        btnStore.appendChild(dot);
      } else if (!wantDot && existingDot) {
        existingDot.remove();
      }
    } catch (badgeError) {
      logWarn("[popup]: Library badge refresh failed:", badgeError);
    }
  } finally {
    _popupRefreshBusy = false;
  }
}

const POPUP_REFRESH_INTERVAL = 2500;

function startPopupRefresh(connectionMode) {
  const timer = setInterval(() => refreshPopupState(connectionMode), POPUP_REFRESH_INTERVAL);
  window.addEventListener("pagehide", () => clearInterval(timer), { once: true });
}

// Global event handlers
const popupModule = {
  listeners: {},
  initialized: false,

  init() {
    if (this.initialized) return;
    this.initialized = true;

    // Search Box
    const searchBox = document.getElementById("searchBox");
    this.listeners.searchBoxInput = debounce(async () => {
      const query = searchBox.value;
      const list = await getFreshParserList();
      const filtered = applyParserTagFilter(list, query);
      const hasFilter = query.trim() !== "" || parserFilterState.selectedCategories.size > 0 || parserFilterState.selectedTags.size > 0;
      filterList(hasFilter ? new Set(filtered.map((e) => e.id)) : null);
      await activateSimpleBar("siteList");
    }, 250);

    searchBox.addEventListener("input", this.listeners.searchBoxInput);

    // History Search Box
    const historySearchInput = document.getElementById("historySearchBox");
    this.listeners.historySearchInput = debounce(async () => {
      if (historyState.activeScrollCleanup) {
        historyState.activeScrollCleanup();
        historyState.activeScrollCleanup = null;
      }

      await renderHistory({
        reset: true,
        query: historySearchBox.value,
      });

      updateHistoryFilterResetVisibility(historyFilterResetBtn, historyState, historySearchBox);

      await activateSimpleBar("historyPanel");
      await activateHistoryScroll();
    }, 250);

    historySearchInput.addEventListener("input", this.listeners.historySearchInput);

    // Open userScript Manager
    this.listeners.openManager = async () => {
      await openUserScriptManager();
    };
    document.getElementById("openManager").addEventListener("click", this.listeners.openManager);

    // Open Element Selector
    let buttonDisableTimeout = null;
    this.listeners.openSelector = async function () {
      const button = this;
      if (button.disabled) return;
      button.disabled = true;

      const enableButton = (delay = 2000) => {
        buttonDisableTimeout = setTimeout(() => {
          button.disabled = false;
        }, delay);
      };

      try {
        const currentTheme = await applyThemeSettings();
        let blurMode = false;
        const { colorSettings } = await browser.storage.local.get("colorSettings");

        if (colorSettings) {
          blurMode = colorSettings.applyFgBlur;
        }

        clearTimeout(buttonDisableTimeout);

        const isEdit = button.getAttribute("editMode");
        const [tab] = await browser.tabs.query({
          active: true,
          currentWindow: true,
        });

        if (!tab?.url || /^(chrome-extension|moz-extension):\/\//i.test(tab.url) || tab.url === "about:blank" || tab.url === "about:newtab") {
          showPopupMessage(i18n.t("popupMessage.notSupported"), "error", 2000);
          enableButton();
          return;
        }

        if (tab.status !== "complete") {
          showPopupMessage(i18n.t("popupMessage.waitForLoad"), "warning", 2000);
          enableButton();
          return;
        }

        const translations = i18n._translations[i18n.activeNamespace];

        await browser.tabs.sendMessage(tab.id, {
          action: "startSelectorUI",
          translations,
          fallback: i18n._fallback[i18n.activeNamespace],
          lang: i18n.lang,
          editMode: isEdit,
          theme: currentTheme,
          style: getCurrentStyleAttributes(),
          bg: getCurrentStyleAttributes("#bg-layer"),
          blur: blurMode,
        });

        window.close();
      } catch (err) {
        logError("[popup]: Error injecting selector:", err);
        showPopupMessage(i18n.t("popupMessage.notSupported"), "error", 2000);
        enableButton();
      }
    };
    document.getElementById("openSelector").addEventListener("click", this.listeners.openSelector);

    // Document click handler
    this.listeners.documentClick = (e) => {
      // Main
      if (sectionManager.currentSection === "main") {
        // Parser options
        const openOptions = e.target.closest(".parser-options.open");
        const openedPaserOptions = document.querySelector(".parser-options.open");
        if (!openOptions && openedPaserOptions) {
          if (parserState.isParserAnimating) return;
          closeParserOptions(openedPaserOptions);
          parserState.isParserOpen = false;
        }

        // Close Parser Tag Filter Menu
        const ptfMenu = document.getElementById("parserTagFilterMenu");
        if (ptfMenu?.classList.contains("open") && !ptfMenu.contains(e.target)) {
          ptfMenu.classList.remove("open");
          ptfMenu.style.height = "0";
        }
      }

      // History
      if (sectionManager.currentSection === "history") {
        // Close History Filter Menu
        if (filterMenu.classList.contains("open") && !filterMenu.contains(e.target)) {
          filterMenu.classList.remove("open");
          filterMenu.style.height = "0";
        }
      }

      // Settings
      if (sectionManager.currentSection === "settings") {
        // Close Color Picker
        const pickerEl = document.querySelector(".picker-popover");
        if (pickerEl && !pickerEl.classList.contains("hidden") && !pickerEl.contains(e.target)) {
          closePicker();
        }

        // Close Background Image Settings
        const btnExpandEl = document.querySelector(".bg-url-wrapper .bg-expand-btn");
        const bgExpandableSectionEl = document.querySelector(".bg.expandable-section");
        if (btnExpandEl && bgExpandableSectionEl) {
          if (!bgExpandableSectionEl.contains(e.target) && !btnExpandEl.contains(e.target)) {
            bgExpandableSectionEl.classList.add("hidden");
            btnExpandEl.classList.remove("expanded");
          }
        }
        // Close Global Activity Settings
        const globalActivityBtnEl = document.querySelector(".global-activity-settings-wrapper .bg-expand-btn");
        const globalActivityExpandableSectionEl = document.querySelector("#globalActivityExpandableSection");
        if (globalActivityBtnEl && globalActivityExpandableSectionEl) {
          if (!globalActivityExpandableSectionEl.contains(e.target) && !globalActivityBtnEl.contains(e.target)) {
            closeGlobalActivitySettingsPanel();
          }
        }
        // Close Color Settings
        const btnColorEl = document.querySelector(".color-expand-btn");
        const colorExpandableSectionEl = document.querySelector(".color.expandable-section");
        if (btnColorEl && colorExpandableSectionEl) {
          if (!colorExpandableSectionEl.contains(e.target) && e.target !== btnColorEl) {
            closeColorsModal();
          }
        }
      }
    };

    document.addEventListener("click", this.listeners.documentClick);
  },
};

// DOMContentLoaded Event
let domLoadedListener = null;

domLoadedListener = async () => {
  // Create loading overlay
  const loadingOverlay = document.createElement("div");
  loadingOverlay.className = "page-loading-overlay";

  const spinner = createSpinner();
  loadingOverlay.appendChild(spinner);
  document.body.appendChild(loadingOverlay);

  try {
    // Set Theme
    await applyThemeSettings();

    // i18n
    const i18nReady = i18n.load("extension");
    await i18nReady;

    applyTsPlugins();
    // Check for wide mode parameter
    const params = new URLSearchParams(window.location.search);
    if (params.get("fullpage")) document.documentElement.classList.add("fullPage");

    // Get Connection Mode
    let { webOnlyMode: storedWebMode } = await browser.storage.local.get("webOnlyMode");

    // Initial Setup
    const setup = await browser.storage.local.get("initialSetupDone");
    // Installations that predate webOnlyMode must not be sent through onboarding again.
    if (setup.initialSetupDone && storedWebMode == null) {
      storedWebMode = false;
      await browser.storage.local.set({ webOnlyMode: false });
      await browser.storage.local.remove("onboardingDraft");
    }

    // Motion Preference Check
    await initMotionPreference();

    let onboardingJustCompleted = false;
    if (!setup.initialSetupDone) {
      onboardingJustCompleted = await showOnboarding({ loadingOverlay, i18nReady });
      const { webOnlyMode: activeWebMode } = await browser.storage.local.get("webOnlyMode");
      storedWebMode = activeWebMode;
    }

    const currentConnectionMode = storedWebMode === true ? "web-only" : "default";
    document.body.dataset.connectionMode = currentConnectionMode;

    // Host Permission Check
    const hasPermission = await browser.permissions.contains({
      origins: ["*://*/*"],
    });
    if (!hasPermission) await showHostPermissionDialog(null, loadingOverlay);

    // rpc pause toggle
    setupPauseRPCToggle();

    // Bridge connection status banner (rechecked by the periodic refresh)
    await refreshPopupState(currentConnectionMode);

    // Check for tab load completion
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });

    if (tab && tab.status !== "complete") {
      await new Promise((resolve, reject) => {
        const TIMEOUT_MS = 10_000;
        let settled = false;

        const settle = (fn) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          browser.tabs.onUpdated.removeListener(listener);
          fn();
        };

        const listener = (updatedTabId, changeInfo) => {
          if (updatedTabId === tab.id && changeInfo.status === "complete") {
            settle(resolve);
          }
        };

        browser.tabs.onUpdated.addListener(listener);

        const poll = async () => {
          for (let i = 0; i < 5; i++) {
            await new Promise((r) => setTimeout(r, 300));
            if (settled) return;
            const fresh = await browser.tabs.get(tab.id);
            if (fresh.status === "complete") {
              settle(resolve);
              return;
            }
          }
        };

        poll();

        const timer = setTimeout(() => {
          settle(resolve);
        }, TIMEOUT_MS);
      });
    }

    // Start the Section Manager
    sectionManager.init();
    applyParserOptionLabels();

    // Initialize Filter and Dashboard Buttons
    const btnFilter = document.querySelector("#openFiltersBtn");
    const btnCustomStatus = document.querySelector("#openCustomStatusBtn");
    const btnDashboard = document.querySelector("#openDashboardBtn");
    const btnStore = document.querySelector("#openLibraryBtn");
    btnFilter.onclick = () => openSettingsPage("filter");
    btnCustomStatus.onclick = () => openSettingsPage("customstatus");
    btnDashboard.onclick = () => openDashboardPage();
    btnStore.onclick = () => openStorePage();
    document.querySelector("#openFiltersBtn").appendChild(createSVG(svg_paths.filtersIconPaths));
    document.querySelector("#openCustomStatusBtn").appendChild(createSVG(svg_paths.customStatusIconPaths));
    document.querySelector("#openDashboardBtn").appendChild(createSVG(svg_paths.dashboardIconPaths));
    document.querySelector("#openLibraryBtn").appendChild(createSVG(svg_paths.storeIconPaths));

    const { storeNewScriptIds = [], storeNewScriptNotification = true } = await browser.storage.local.get(["storeNewScriptIds", "storeNewScriptNotification"]);
    if (storeNewScriptNotification && storeNewScriptIds.length > 0) {
      const dot = document.createElement("span");
      dot.className = "library-badge-dot";
      btnStore.appendChild(dot);
    }

    // Initial render
    const renderStatus = await renderList();
    await activateSimpleBar("siteList");
    await buildParserTagCache();

    // Initial Tutorial
    if (renderStatus && !onboardingJustCompleted) {
      const tutorial = await browser.storage.local.get("initialTutorialDone");
      if (!tutorial.initialTutorialDone) {
        await showInitialTutorial(currentConnectionMode);
      }
    }

    // Initialize History Handlers
    initHistoryHandlers();

    // Initialize Parser Tag Filter
    initParserTagFilter();

    // Initialize popup module
    popupModule.init();
    applyTranslations();

    // Light periodic refresh while the popup is open
    startPopupRefresh(currentConnectionMode);
  } catch (error) {
    logError("[popup]: Error loading settings:", error);
    try {
      await showAlert(i18n.t("popup.loadFailed"), error?.message ?? "", "danger");
    } catch (_) {
      // Dialog unavailable - already logged above.
    }
  } finally {
    loadingOverlay.remove();
  }

  // Apply Custom Colors
  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  applyColorSettings(0);
  applyBackgroundSettings(0);
};

document.addEventListener("DOMContentLoaded", domLoadedListener);
