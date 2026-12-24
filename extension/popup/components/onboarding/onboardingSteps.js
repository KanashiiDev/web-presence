function onboardingMake(tag, className = "", text = "") {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function onboardingCreateStep(kind) {
  const step = document.createElement("section");
  step.className = `onboarding-step onboarding-step-${kind}`;
  step.dataset.step = kind;
  return step;
}

function onboardingCreateStepLayout(kind, eyebrow, title) {
  const step = onboardingCreateStep(kind);
  const head = onboardingMake("div", "onboarding-step-head");
  head.append(eyebrow, title);
  const content = onboardingMake("div", "onboarding-step-content");
  step.append(head, content);
  return { step, head, content };
}

function onboardingCreateStatus() {
  const status = onboardingMake("div", "onboarding-status");
  status.hidden = true;
  const dot = onboardingMake("span", "onboarding-status-dot");
  dot.setAttribute("aria-hidden", "true");
  const body = onboardingMake("div", "onboarding-status-body");
  const text = onboardingMake("span", "onboarding-status-text");
  const hint = onboardingMake("span", "onboarding-status-hint");
  body.append(text, hint);
  status.append(dot, body);
  return { status, text, hint };
}

function onboardingEyebrow(key) {
  return onboardingMake("span", "onboarding-eyebrow", i18n.t(key));
}

function onboardingTitle(key) {
  const title = onboardingMake("h2", "onboarding-title", i18n.t(key));
  title.tabIndex = -1;
  return title;
}

function onboardingText(key) {
  return onboardingMake("p", "onboarding-text", i18n.t(key));
}

function onboardingDisplayText(value) {
  if (typeof value !== "string") return "";
  return wpIsEncoded(value) ? wpDecodeField(value) : value;
}

function onboardingRenderWelcome() {
  const { step, head } = onboardingCreateStepLayout("welcome", onboardingEyebrow("onboarding.step.welcome"), onboardingTitle("onboarding.welcome.headline"));
  head.appendChild(onboardingText("onboarding.welcome.body"));
  return step;
}

function onboardingRenderLanguage(controller) {
  const { step, head, content } = onboardingCreateStepLayout("language", onboardingEyebrow("onboarding.step.language"), onboardingTitle("onboarding.language.title"));
  const options = onboardingMake("div", "onboarding-options");
  options.appendChild(onboardingRenderLoader("onboarding.language.loading"));
  head.appendChild(onboardingText("onboarding.language.body"));
  content.appendChild(options);

  const refreshScroll = () => {
    if (content.isConnected) void activateSimpleBar(content);
  };

  let disposed = false;
  controller.setStepCleanup(() => {
    disposed = true;
  });

  const loadLanguages = async () => {
    try {
      const { languages, currentLang } = await loadExtensionLanguages();
      if (disposed || !step.isConnected) return;

      let active = controller.state.lang || currentLang || i18n.lang || "en";
      if (!languages.some((item) => item.code === active)) {
        active = languages.some((item) => item.code === "en") ? "en" : languages[0]?.code || "en";
      }
      controller.state.lang = active;

      options.replaceChildren();
      for (const { code, label } of languages) {
        const card = onboardingMake("button", "onboarding-option onboarding-language-option");
        card.type = "button";
        card.dataset.lang = code;
        const selected = code === active;
        card.classList.toggle("is-selected", selected);
        card.setAttribute("aria-pressed", String(selected));

        const body = onboardingMake("span", "onboarding-option-body");
        body.append(onboardingMake("span", "onboarding-option-title", label), onboardingMake("span", "onboarding-option-desc", code));

        const radio = onboardingMake("span", "onboarding-option-radio");
        radio.setAttribute("aria-hidden", "true");
        card.append(body, radio);

        card.addEventListener("click", async () => {
          if (code === controller.state.lang) return;
          controller.state.lang = code;
          await controller.applyLanguage(code);
        });
        options.appendChild(card);
      }
      refreshScroll();
    } catch (err) {
      if (disposed || !step.isConnected) return;
      logWarn("[onboarding]: Failed to load languages:", err);
      options.replaceChildren(onboardingMake("div", "empty-state onboarding-activities-empty", i18n.t("onboarding.language.loadFailed")));
      refreshScroll();
    }
  };

  void loadLanguages();
  return step;
}

function onboardingRenderHostPermission(controller) {
  const { state } = controller;
  const { step, head, content } = onboardingCreateStepLayout(
    "permission",
    onboardingEyebrow("onboarding.step.hostPermission"),
    onboardingTitle("onboarding.hostPermission.title"),
  );

  const { status, text: statusText, hint: statusHint } = onboardingCreateStatus();
  status.hidden = false;

  const actions = onboardingMake("div", "onboarding-step-actions");
  const grantBtn = document.createElement("button");
  grantBtn.type = "button";
  grantBtn.className = "btn btn-primary";
  grantBtn.textContent = i18n.t("setup.permission.grant");
  actions.appendChild(grantBtn);
  head.appendChild(onboardingText("setup.permission.message"));
  content.append(status, actions);

  const updateUi = () => {
    const granted = state.hostPermissionGranted === true;
    status.dataset.tone = granted ? "ok" : "waiting";
    statusText.textContent = i18n.t(granted ? "onboarding.permission.granted" : "setup.permission.header");
    statusHint.textContent = granted ? "" : i18n.t("onboarding.hostPermission.hint");
    actions.hidden = granted;
    controller.refreshChrome();
  };

  let requesting = false;
  grantBtn.addEventListener("click", async () => {
    if (requesting) return;
    requesting = true;
    grantBtn.disabled = true;
    try {
      const granted = await browser.permissions.request({ origins: ["*://*/*"] });
      if (granted) state.hostPermissionGranted = true;
    } catch (err) {
      logError("[onboarding]: Host permission request failed:", err);
    } finally {
      requesting = false;
      grantBtn.disabled = false;
      if (step.isConnected) updateUi();
      else controller.refreshChrome();
    }
  });

  const syncPermission = async () => {
    const granted = await browser.permissions.contains({ origins: ["*://*/*"] }).catch(() => false);
    if (granted === state.hostPermissionGranted) return;
    state.hostPermissionGranted = granted;
    if (step.isConnected) updateUi();
    else controller.refreshChrome();
  };
  const onFocus = () => void syncPermission();
  window.addEventListener("focus", onFocus);
  controller.setStepCleanup(() => window.removeEventListener("focus", onFocus));

  updateUi();
  return step;
}

function onboardingShowUserScriptsTutorial(config) {
  const body = onboardingMake("div", "onboarding-tutorial-body");
  const image = document.createElement("img");
  image.className = "onboarding-tutorial-image";
  image.src = config.image;
  image.alt = i18n.t("userscript.apiWarn.fixTitle");
  body.appendChild(image);
  createContentModal(i18n.t("userscript.apiWarn.fixTitle"), body, "onboarding-tutorial-modal");
}

function onboardingRenderUserScripts(controller) {
  const { state } = controller;
  const { step, head, content } = onboardingCreateStepLayout("permission", onboardingEyebrow("onboarding.step.userScripts"), onboardingTitle("userscript.apiWarn.title"));

  const config = getUserScriptsPermissionConfig();
  const intro = onboardingMake("p", "onboarding-text");
  intro.append(...parseTemplate(i18n.t("userscript.apiWarn.whyText")));

  const { status, text: statusText } = onboardingCreateStatus();
  status.hidden = false;

  const guide = onboardingMake("div", "onboarding-guide");
  const tutorialBtn = document.createElement("button");
  tutorialBtn.type = "button";
  tutorialBtn.className = "btn btn-ghost btn-sm onboarding-tutorial-btn";
  tutorialBtn.textContent = i18n.t("userscript.apiWarn.fixTitle");
  tutorialBtn.addEventListener("click", () => onboardingShowUserScriptsTutorial(config));
  guide.appendChild(tutorialBtn);

  const list = document.createElement("ol");
  list.className = "onboarding-guide-steps";
  const stepKeys = [
    "userscript.apiWarn.fixStep1",
    "userscript.apiWarn.fixStep2",
    config.type === "firefox" ? "userscript.apiWarn.fixStep3-moz" : "userscript.apiWarn.fixStep3",
    ...(config.type === "firefox" ? ["userscript.apiWarn.fixStep3.5-moz"] : []),
  ];
  for (const key of stepKeys) list.appendChild(onboardingMake("li", "", i18n.t(key)));
  const permissionStep = document.createElement("li");
  permissionStep.append(...parseTemplate(i18n.t("userscript.apiWarn.fixStep4"), {}, { code_permission: config.permissionLabel }));
  list.appendChild(permissionStep);
  list.appendChild(onboardingMake("li", "", i18n.t("userscript.apiWarn.fixStep5")));
  guide.appendChild(list);

  const actions = onboardingMake("div", "onboarding-step-actions");
  const recheckBtn = document.createElement("button");
  recheckBtn.type = "button";
  recheckBtn.className = "btn btn-secondary";
  recheckBtn.textContent = i18n.t("setup.permission.grant.retry");
  actions.appendChild(recheckBtn);

  head.appendChild(intro);
  content.append(status, guide, actions);

  const updateUi = () => {
    const allowed = state.userScriptsAllowed === true;
    status.dataset.tone = allowed ? "ok" : "waiting";
    statusText.textContent = i18n.t(allowed ? "onboarding.permission.granted" : "setup.permission.header");
    guide.hidden = allowed;
    actions.hidden = allowed;
    controller.refreshChrome();
  };

  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    recheckBtn.disabled = true;
    status.dataset.tone = "checking";
    statusText.textContent = i18n.t("common.wait");
    try {
      state.userScriptsAllowed = (await hasUserScriptsPermission()) === true;
    } catch {
      state.userScriptsAllowed = false;
    } finally {
      checking = false;
      recheckBtn.disabled = false;
      if (step.isConnected) updateUi();
      else controller.refreshChrome();
    }
  };

  recheckBtn.addEventListener("click", () => void check());
  const onFocus = () => {
    if (state.userScriptsAllowed !== true) void check();
  };
  window.addEventListener("focus", onFocus);
  controller.setStepCleanup(() => window.removeEventListener("focus", onFocus));

  updateUi();
  return step;
}

function onboardingRenderRuntime(controller) {
  const { state } = controller;
  const { step, head, content } = onboardingCreateStepLayout("runtime", onboardingEyebrow("onboarding.step.runtime"), onboardingTitle("onboarding.runtime.title"));
  head.appendChild(onboardingText("onboarding.runtime.body"));

  const options = onboardingMake("div", "onboarding-options");
  const cards = new Map();

  const modes = [
    {
      mode: "web-only",
      title: "onboarding.runtime.webOnly.title",
      badge: "onboarding.runtime.webOnly.badge",
      desc: "onboarding.runtime.webOnly.desc",
      icon: svg_paths.storeIconPaths,
    },
    {
      mode: "default",
      title: "onboarding.runtime.desktop.title",
      badge: "onboarding.runtime.desktop.badge",
      desc: "onboarding.runtime.desktop.desc",
      icon: svg_paths.dashboardIconPaths,
    },
  ];

  for (const config of modes) {
    const card = onboardingMake("button", "onboarding-option");
    card.type = "button";
    card.dataset.mode = config.mode;
    card.setAttribute("aria-pressed", String(state.mode === config.mode));

    const icon = onboardingMake("span", "onboarding-option-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.appendChild(createSVG(config.icon, { width: 16, height: 16, stroke: "var(--link-color)" }));

    const body = onboardingMake("span", "onboarding-option-body");
    const head = onboardingMake("span", "onboarding-option-head");
    head.append(onboardingMake("span", "onboarding-option-title", i18n.t(config.title)), createBadge(i18n.t(config.badge), "badge-secondary badge-xs badge-rounded"));
    body.append(head, onboardingMake("span", "onboarding-option-desc", i18n.t(config.desc)));

    const radio = onboardingMake("span", "onboarding-option-radio");
    radio.setAttribute("aria-hidden", "true");

    card.append(icon, body, radio);
    card.addEventListener("click", () => controller.selectMode(config.mode));
    options.appendChild(card);
    cards.set(config.mode, card);
  }

  content.append(options);

  let checkSeq = 0;

  const setSelection = () => {
    for (const [mode, card] of cards) {
      const isSelected = state.mode === mode;
      card.classList.toggle("is-selected", isSelected);
      card.setAttribute("aria-pressed", String(isSelected));
    }
  };

  const checkStatus = async () => {
    const mode = state.mode;
    if (!mode) return;
    const localSeq = ++checkSeq;

    let response = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await browser.runtime.sendMessage({ type: "IS_RPC_CONNECTED" }).catch(() => null);
      if (!response?.mode || response.mode === mode) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (localSeq !== checkSeq || mode !== state.mode) return;

    state.runtimeConnected = response?.mode === mode && response.ok === true;
  };

  controller.setRuntimeRefresh(() => {
    setSelection();
    if (state.mode) void checkStatus();
  });

  const timer = setInterval(() => {
    if (state.mode) void checkStatus();
  }, 5000);
  controller.setStepCleanup(() => {
    clearInterval(timer);
    state.runtimeConnected = null;
  });

  setSelection();
  if (state.mode) void checkStatus();

  return step;
}

async function fetchLatestVersion() {
  try {
    const res = await fetch("https://api.github.com/repos/KanashiiDev/web-presence/releases/latest", { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const version = data.tag_name?.replace(/^v/, "") ?? null;
    if (version) return version;
  } catch (e) {
    logInfo("GitHub version could not be retrieved, fallback is being used:", e);
  }

  return browser.runtime.getManifest().version;
}

async function onboardingRenderPlatform() {
  const version = await fetchLatestVersion();
  const eyebrow = onboardingEyebrow("onboarding.step.platform");
  const title = onboardingTitle("onboarding.platform.title");
  const { step, head, content } = onboardingCreateStepLayout("platform", eyebrow, title);
  const body = onboardingText("onboarding.platform.body");

  const container = onboardingMake("div", "onboarding-platform-container");

  const addDropdown = (label, options) => {
    container.appendChild(createPlatformDropdown(label, options, version));
  };

  addDropdown("Windows", [
    {
      label: "Installer (EXE)",
      url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-x64-installer.exe",
    },
    { label: "Portable (ZIP)", url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-x64.zip" },
  ]);

  addDropdown("Linux", [
    {
      label: "AppImage (x64)",
      url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-x86_64.AppImage",
    },
    { label: "DEB (x64)", url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-amd64.deb" },
    { label: "RPM (x64)", url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-x86_64.rpm" },
    {
      label: "TAR.ZST (x64)",
      url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-x64.pkg.tar.zst",
    },
    { label: "More", url: "https://github.com/KanashiiDev/web-presence#installation-guide" },
  ]);

  addDropdown("MacOS", [
    {
      label: "Universal",
      url: "https://github.com/KanashiiDev/web-presence/releases/download/{version}/web-presence-{version}-universal.dmg",
    },
  ]);

  head.appendChild(body);
  content.appendChild(container);
  return step;
}

function onboardingRenderActivities(controller) {
  const { state } = controller;
  if (state.activityMode !== "popular" && state.activityMode !== "all") state.activityMode = "popular";
  const { step, head, content } = onboardingCreateStepLayout(
    "activities",
    onboardingEyebrow("onboarding.step.activities"),
    onboardingTitle("onboarding.activities.title"),
  );

  const toggleWrap = onboardingMake("div", "onboarding-activity-toggle-wrap");
  const toggleEl = document.createElement("div");
  toggleEl.className = "segmented-toggle";
  const toggleModes = [
    { value: "popular", key: "onboarding.activities.popular" },
    { value: "all", key: "common.all" },
  ];
  toggleModes.forEach(({ value, key }) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "segmented-option";
    btn.dataset.mode = value;
    btn.textContent = i18n.t(key);
    if (state.activityMode === value) btn.classList.add("active");
    btn.addEventListener("click", async () => {
      if (state.activityMode === value || state.installing) return;
      state.activityMode = value;
      controller.saveDraft();
      toggleEl.querySelectorAll(".segmented-option").forEach((b) => b.classList.toggle("active", b.dataset.mode === value));
      const scripts = await onboardingFetchCatalog();
      state.catalog = onboardingRankCatalog(scripts, state.activityMode);
      renderCatalog();
    });
    toggleEl.appendChild(btn);
  });
  toggleWrap.appendChild(toggleEl);

  const summary = onboardingMake("div", "onboarding-selection-summary");
  const list = onboardingMake("div", "onboarding-activity-list");
  const status = onboardingMake("div", "onboarding-install-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  head.append(onboardingText("onboarding.activities.body"), toggleWrap);
  content.append(summary, list, status);

  const refreshScroll = () => {
    if (content.isConnected) void activateSimpleBar(content);
  };

  let loading = !state.catalog;
  let progress = { current: 0, total: 0 };
  const rowRefs = new Map();
  const rowStatus = new Map();

  const pendingSelected = () => (state.catalog || []).filter((entry) => state.selected.has(entry.id) && !state.installed.has(entry.id));
  const failedEntries = () => (state.catalog || []).filter((entry) => state.failed.has(entry.id) && !state.installed.has(entry.id));
  const installedCount = () => (state.catalog || []).filter((entry) => state.installed.has(entry.id)).length;

  const updateSummary = () => {
    const selectedCount = pendingSelected().length;
    let text = i18n.t("onboarding.activities.noneSelected");
    if (state.installing) text = i18n.t("onboarding.activities.installing", progress);
    else if (installedCount()) text = i18n.t("onboarding.activities.installedSummary", { count: installedCount() });
    else if (selectedCount) text = i18n.t("onboarding.activities.selected", { count: selectedCount });
    summary.textContent = text;
  };

  const updateRow = (id) => {
    const ref = rowRefs.get(id);
    if (!ref) return;
    const installed = state.installed.has(id);
    const failed = state.failed.has(id) && !installed;
    const selected = state.selected.has(id) && !installed;
    const installing = rowStatus.get(id) === "installing";
    const { button, stateEl } = ref;

    button.classList.toggle("is-selected", selected);
    button.classList.toggle("is-installed", installed);
    button.classList.toggle("is-error", failed);
    button.disabled = installed;
    button.setAttribute("aria-pressed", String(selected));

    stateEl.replaceChildren();
    if (installing) {
      stateEl.appendChild(createSpinner("onboarding-row-spinner"));
    } else if (installed) {
      stateEl.appendChild(createBadge(i18n.t("onboarding.activities.installed"), "badge-success-dark badge-xs badge-rounded"));
    } else if (failed) {
      stateEl.appendChild(createSVG(svg_paths.exclamationIconPaths, { width: 14, height: 14, stroke: "var(--red-color)" }));
    } else {
      const check = onboardingMake("span", "onboarding-activity-check");
      check.appendChild(createSVG(svg_paths.checkIconPaths, { width: 11, height: 11, stroke: "var(--text-color-btn)", strokeWidth: 3 }));
      stateEl.appendChild(check);
    }
  };

  const toggle = (entry) => {
    if (state.installing || state.installed.has(entry.id)) return;
    if (state.selected.has(entry.id)) state.selected.delete(entry.id);
    else state.selected.add(entry.id);
    state.failed.delete(entry.id);
    rowStatus.delete(entry.id);
    controller.saveDraft();
    updateRow(entry.id);
    updateSummary();
    controller.refreshChrome();
  };

  const createRow = (entry) => {
    const button = onboardingMake("button", "onboarding-activity");
    button.type = "button";
    button.dataset.id = entry.id;

    const icon = onboardingMake("span", "onboarding-activity-icon");
    const img = document.createElement("img");
    img.className = "onboarding-activity-favicon hidden-visibility";
    img.alt = "";
    img.dataset.src = entry.domain || "";
    icon.appendChild(img);

    const textWrap = onboardingMake("span", "onboarding-activity-text");
    const title = onboardingMake("span", "onboarding-activity-title", onboardingDisplayText(entry.meta.title) || entry.domain || entry.id);
    textWrap.append(title);

    const stateEl = onboardingMake("span", "onboarding-activity-state");
    button.append(icon, textWrap, stateEl);
    button.addEventListener("click", () => toggle(entry));

    rowRefs.set(entry.id, { button, stateEl });
    updateRow(entry.id);
    return button;
  };

  const renderCatalog = () => {
    list.replaceChildren();
    rowRefs.clear();
    rowStatus.clear();
    for (const entry of state.catalog) list.appendChild(createRow(entry));

    if (!state.catalog.length) {
      list.appendChild(onboardingMake("div", "empty-state onboarding-activities-empty", i18n.t("onboarding.activities.empty")));
    }

    loadFavIcons([...list.querySelectorAll("img[data-src]")]);
    updateSummary();
    refreshScroll();
    controller.refreshChrome();
  };

  const renderLoadError = () => {
    list.replaceChildren();
    const empty = onboardingMake("div", "empty-state onboarding-activities-empty");
    const retry = onboardingMake("button", "btn btn-ghost btn-sm", i18n.t("onboarding.activities.retry"));
    retry.type = "button";
    retry.addEventListener("click", () => void loadCatalog());
    empty.append(onboardingMake("p", "", i18n.t("onboarding.activities.loadFailed")), retry);
    list.appendChild(empty);
    refreshScroll();
  };

  const loadCatalog = async () => {
    loading = true;
    list.replaceChildren(onboardingRenderLoader());
    status.textContent = "";
    refreshScroll();
    controller.refreshChrome();

    try {
      await controller.loadCatalog();
      loading = false;
      renderCatalog();
    } catch (err) {
      loading = false;
      logWarn("[onboarding]: Failed to load the activity catalog:", err);
      renderLoadError();
    }
    updateSummary();
    controller.refreshChrome();
  };

  const runInstall = async (entries) => {
    if (!entries.length || state.installing) return;
    status.dataset.tone = "";
    progress = { current: 0, total: entries.length };
    await controller.installActivities(entries, {
      onStart: (entry, current, total) => {
        progress = { current, total };
        rowStatus.set(entry.id, "installing");
        updateRow(entry.id);
        status.textContent = i18n.t("onboarding.activities.installing", { current, total });
      },
      onSuccess: (entry) => {
        rowStatus.set(entry.id, "installed");
        updateRow(entry.id);
      },
      onError: (entry) => {
        rowStatus.set(entry.id, "error");
        updateRow(entry.id);
      },
    });

    const failures = failedEntries().length;
    if (failures) {
      status.dataset.tone = "error";
      status.textContent = i18n.t("onboarding.activities.failedSummary", { count: failures });
    } else {
      status.dataset.tone = "success";
      status.textContent = i18n.t("onboarding.activities.installedSummary", { count: installedCount() });
    }

    updateSummary();
    controller.refreshChrome();
  };

  state.activitiesView = {
    getPrimaryState: () => {
      if (loading) return { label: i18n.t("common.continue"), disabled: true };
      if (state.installing) return { label: i18n.t("onboarding.activities.installing", progress), disabled: true };
      if (failedEntries().length) return { label: i18n.t("onboarding.activities.retryFailed", { count: failedEntries().length }), disabled: false };
      if (pendingSelected().length) return { label: i18n.t("onboarding.activities.install", { count: pendingSelected().length }), disabled: false };
      return { label: i18n.t("common.continue"), disabled: false };
    },
    onPrimary: async () => {
      if (state.installing) return;
      if (failedEntries().length) {
        await runInstall(failedEntries());
        return;
      }
      if (pendingSelected().length) {
        await runInstall(pendingSelected());
        return;
      }
      controller.goNext();
    },
  };

  loadCatalog();
  return step;
}

function onboardingRenderDone(controller) {
  const { state } = controller;
  const { step, head, content } = onboardingCreateStepLayout("done", onboardingEyebrow("onboarding.step.done"), onboardingTitle("onboarding.done.title"));
  const catalog = state.catalog || [];
  const installedCount = catalog.filter((entry) => state.installed.has(entry.id)).length;
  const failedCount = catalog.filter((entry) => state.failed.has(entry.id) && !state.installed.has(entry.id)).length;
  const modeLabel = state.mode === "web-only" ? i18n.t("onboarding.runtime.webOnly.title") : i18n.t("onboarding.runtime.desktop.title");

  const summary = onboardingMake("div", "onboarding-summary");

  const connectionRow = onboardingMake("div", "onboarding-summary-row");
  connectionRow.append(
    onboardingMake("span", "onboarding-summary-label", i18n.t("onboarding.done.connection")),
    onboardingMake("span", "onboarding-summary-value", modeLabel),
  );

  const activitiesRow = onboardingMake("div", "onboarding-summary-row");
  const activitiesDisabled = state.userScriptsAllowed !== true;
  const activitiesValue = onboardingMake(
    "span",
    "onboarding-summary-value",
    activitiesDisabled
      ? i18n.t("onboarding.done.disabled")
      : installedCount
        ? i18n.t("onboarding.done.count", { count: installedCount })
        : i18n.t("onboarding.done.none"),
  );
  if (installedCount && !activitiesDisabled) activitiesValue.classList.add("is-success");
  activitiesRow.append(onboardingMake("span", "onboarding-summary-label", i18n.t("onboarding.done.activities")), activitiesValue);

  summary.append(connectionRow, activitiesRow);

  head.appendChild(onboardingText("onboarding.done.body"));
  content.appendChild(summary);

  if (failedCount) {
    content.appendChild(onboardingMake("p", "onboarding-warning", i18n.t("onboarding.done.partial")));
  }

  return step;
}

function onboardingRenderLoader(textKey = "onboarding.activities.loading") {
  const wrap = onboardingMake("div", "onboarding-loading");
  wrap.append(createSpinner("onboarding-loader-spinner"), onboardingMake("span", "onboarding-loading-text", i18n.t(textKey)));
  return wrap;
}

async function onboardingFetchCatalog() {
  const readRepos = async () => {
    const result = await sendAction("store_listRepos");
    if (!result?.ok) throw new Error(result?.error || "store_listRepos failed");
    return Array.isArray(result.list) ? result.list : [];
  };

  let repos = await readRepos();
  let mainRepo = repos.find((repo) => repo?.id === ONBOARDING_MAIN_REPO_ID);

  if (!mainRepo) {
    const added = await sendAction("store_addRepo", { url: ONBOARDING_MAIN_REPO_URL });
    if (!added?.ok) throw new Error(added?.error || "store_addRepo failed");
    repos = await readRepos();
    mainRepo = repos.find((repo) => repo?.id === ONBOARDING_MAIN_REPO_ID);
  }

  if (!mainRepo) throw new Error("Main activity repository is unavailable");

  if (!Array.isArray(mainRepo.scripts) || !mainRepo.scripts.length) {
    const refreshed = await sendAction("store_checkRepoUpdates", { repoId: ONBOARDING_MAIN_REPO_ID });
    if (!refreshed?.ok) throw new Error(refreshed?.error || "store_checkRepoUpdates failed");
    repos = await readRepos();
    mainRepo = repos.find((repo) => repo?.id === ONBOARDING_MAIN_REPO_ID);
  }

  return ((mainRepo && mainRepo.scripts) || []).filter((meta) => meta && typeof meta === "object" && meta.id && meta.file);
}

function onboardingRankCatalog(scripts, mode = "popular") {
  const seen = new Set();
  const ranked = [];
  const remaining = [];

  for (const meta of scripts) {
    if (seen.has(meta.id)) continue;
    seen.add(meta.id);

    const rawDomains = Array.isArray(meta.domain) ? meta.domain : typeof meta.domain === "string" ? meta.domain.split(",") : [];
    const domains = rawDomains.filter((domain) => typeof domain === "string" && domain.trim()).map((domain) => domain.trim().toLowerCase().replace(/^\*\./, ""));
    const rank = domains.reduce((best, domain) => {
      const index = ONBOARDING_POPULAR_DOMAINS.indexOf(domain);
      return index === -1 ? best : Math.min(best, index);
    }, Number.POSITIVE_INFINITY);

    const entry = { id: meta.id, repoId: ONBOARDING_MAIN_REPO_ID, meta, domain: domains[0] || "", rank };
    if (Number.isFinite(rank)) ranked.push(entry);
    else remaining.push(entry);
  }

  ranked.sort((a, b) => a.rank - b.rank);
  if (mode === "all") return [...ranked, ...remaining];
  const selection = ranked.slice(0, 12);
  if (selection.length < 8) selection.push(...remaining.slice(0, 8 - selection.length));
  return selection;
}
