const ONBOARDING_DRAFT_KEY = "onboardingDraft";
const ONBOARDING_MAIN_REPO_ID = "KanashiiDev__web-presence-activities__main";
const ONBOARDING_MAIN_REPO_URL = "https://github.com/KanashiiDev/web-presence-activities";
const ONBOARDING_POPULAR_DOMAINS = [
  "youtube.com",
  "music.youtube.com",
  "soundcloud.com",
  "twitch.tv",
  "netflix.com",
  "primevideo.com",
  "music.apple.com",
  "music.amazon.com",
  "deezer.com",
  "tidal.com",
  "crunchyroll.com",
  "kick.com",
  "bilibili.tv",
  "vk.com",
];

const ONBOARDING_MAX_STEPS = 8;

function onboardingStepIds(state) {
  const steps = ["welcome", "language", "hostPermission", "userScripts", "runtime"];
  if (state.mode === "default") steps.push("platform");
  if (state.userScriptsAllowed) steps.push("activities");
  steps.push("done");
  return steps;
}

async function showOnboarding({ loadingOverlay, i18nReady } = {}) {
  if (loadingOverlay) loadingOverlay.remove();

  const state = {
    step: 0,
    mode: null,
    lang: null,
    hostPermissionGranted: false,
    userScriptsAllowed: false,
    activityMode: "popular",
    selected: new Set(),
    installed: new Set(),
    failed: new Set(),
    catalog: null,
    installing: false,
    activitiesView: null,
    onLeaveStep: null,
    runtimeRefresh: null,
    runtimeConnected: false,
  };

  const [hostPermissionGranted, userScriptsAllowed] = await Promise.all([
    browser.permissions.contains({ origins: ["*://*/*"] }).catch(() => false),
    hasUserScriptsPermission().catch(() => false),
  ]);
  state.hostPermissionGranted = hostPermissionGranted === true;
  state.userScriptsAllowed = userScriptsAllowed === true;

  const totalSteps = () => onboardingStepIds(state).length;
  const currentStepId = () => onboardingStepIds(state)[state.step] || "welcome";

  const stored = await browser.storage.local.get(ONBOARDING_DRAFT_KEY).catch(() => ({}));
  const draft = stored?.[ONBOARDING_DRAFT_KEY];
  if (draft && typeof draft === "object") {
    if (draft.mode === "web-only" || draft.mode === "default") state.mode = draft.mode;
    const steps = onboardingStepIds(state);
    const draftStepId = typeof draft.stepId === "string" ? steps.indexOf(draft.stepId) : -1;
    if (draftStepId !== -1) state.step = draftStepId;
    else if (typeof draft.stepId === "string") state.step = steps.indexOf("done");
    else if (Number.isInteger(draft.step)) state.step = Math.max(0, Math.min(draft.step, steps.length - 1));
    if (Array.isArray(draft.selected)) state.selected = new Set(draft.selected.filter((id) => typeof id === "string"));
    if (Array.isArray(draft.installed)) state.installed = new Set(draft.installed.filter((id) => typeof id === "string"));
    if (Array.isArray(draft.failed)) state.failed = new Set(draft.failed.filter((id) => typeof id === "string"));
    if (draft.activityMode === "popular" || draft.activityMode === "all") state.activityMode = draft.activityMode;
  }
  const runtimeIndex = onboardingStepIds(state).indexOf("runtime");
  if (!state.mode && state.step > runtimeIndex) state.step = runtimeIndex;
  const hostPermissionIndex = onboardingStepIds(state).indexOf("hostPermission");
  if (!state.hostPermissionGranted && state.step > hostPermissionIndex) state.step = hostPermissionIndex;

  const knownInstalled = await onboardingReadInstalledIds();
  knownInstalled.forEach((id) => state.installed.add(id));

  const shell = onboardingCreateShell();
  document.body.appendChild(shell.overlay);

  let resolveFlow;
  const flow = new Promise((resolve) => (resolveFlow = resolve));
  let activeStep = null;
  let closed = false;

  const saveDraft = () =>
    browser.storage.local
      .set({
        [ONBOARDING_DRAFT_KEY]: {
          step: Math.min(state.step, totalSteps() - 1),
          stepId: currentStepId(),
          mode: state.mode,
          activityMode: state.activityMode,
          selected: [...state.selected],
          installed: [...state.installed],
          failed: [...state.failed],
        },
      })
      .catch(() => {});

  const updateChrome = () => {
    const stepNumber = state.step + 1;
    const stepId = currentStepId();
    shell.stepLabel.textContent = i18n.t("onboarding.progress", { current: stepNumber, total: totalSteps() });
    shell.progress.setAttribute("aria-valuenow", String(stepNumber));
    shell.progress.setAttribute("aria-valuemax", String(totalSteps()));
    shell.segments.forEach((segment, index) => {
      segment.hidden = index >= totalSteps();
      segment.classList.toggle("is-active", index <= state.step && index < totalSteps());
      segment.classList.toggle("is-current", index === state.step);
    });

    let primary = { label: i18n.t("common.continue"), disabled: false };
    if (stepId === "welcome") primary = { label: i18n.t("onboarding.welcome.getStarted"), disabled: false };
    if (stepId === "hostPermission") primary = { label: i18n.t("common.continue"), disabled: !state.hostPermissionGranted };
    if (stepId === "runtime") primary = { label: i18n.t("common.continue"), disabled: !state.mode };
    if (stepId === "activities") primary = state.activitiesView?.getPrimaryState() ?? { label: i18n.t("common.continue"), disabled: true };
    if (stepId === "done") primary = { label: i18n.t("onboarding.done.start"), disabled: false };

    shell.primaryBtn.textContent = primary.label;
    shell.primaryBtn.disabled = primary.disabled || state.installing;
    shell.primaryBtn.setAttribute("aria-busy", state.installing ? "true" : "false");
    shell.backBtn.hidden = state.step === 0;
    shell.backBtn.disabled = state.installing;
  };

  const finish = async () => {
    if (closed || state.installing) return false;
    closed = true;
    shell.error.hidden = true;
    try {
      await browser.storage.local.set({ webOnlyMode: state.mode === "web-only", initialSetupDone: true });
      await browser.storage.local.remove(ONBOARDING_DRAFT_KEY);
    } catch (err) {
      closed = false;
      logError("[onboarding]: Failed to save setup state:", err);
      shell.error.textContent = i18n.t("onboarding.finishError");
      shell.error.hidden = false;
      return false;
    }

    state.onLeaveStep = null;
    const tab = await browser.tabs.getCurrent().catch(() => null);
    if (tab?.id != null) {
      await browser.tabs.remove(tab.id).catch(() => {});
    }
    shell.overlay.classList.add("is-closing");
    await new Promise((resolve) => setTimeout(resolve, shouldAnimate() ? 180 : 0));
    const finalContent = activeStep?.querySelector(".onboarding-step-content");
    shell.overlay.remove();
    if (finalContent) void destroySimplebar(finalContent);
    resolveFlow(true);
    return true;
  };

  const controller = {
    state,
    saveDraft,
    refreshChrome: updateChrome,
    setStepCleanup: (fn) => {
      state.onLeaveStep = fn;
    },
    setRuntimeRefresh: (fn) => {
      state.runtimeRefresh = fn;
    },
    selectMode: async (mode) => {
      if (state.installing) return;
      state.mode = mode;
      document.body.dataset.connectionMode = mode;
      await saveDraft();
      await browser.storage.local.set({ webOnlyMode: mode === "web-only" }).catch(() => {});
      updateChrome();
      state.runtimeRefresh?.();
    },
    applyLanguage: async (lang) => {
      if (state.installing) return;
      await i18nReady;
      await i18n.setLang(lang, "extension");
      state.lang = lang;
      shell.backBtn.textContent = i18n.t("button.back");
      shell.error.hidden = true;
      state.onLeaveStep?.();
      state.onLeaveStep = null;
      await mountStep(0);
    },
    goNext: () => {
      if (state.installing) return;
      goTo(state.step + 1);
    },
    goBack: () => {
      if (state.installing) return;
      goTo(state.step - 1);
    },
    loadCatalog: async () => {
      if (state.catalog) return state.catalog;
      const scripts = await onboardingFetchCatalog();
      const installed = await onboardingReadInstalledIds();
      installed.forEach((id) => state.installed.add(id));
      state.catalog = onboardingRankCatalog(scripts, state.activityMode);
      return state.catalog;
    },
    installActivities: async (entries, hooks = {}) => {
      if (state.installing || !entries.length) return { installed: 0, failed: 0 };
      state.installing = true;
      updateChrome();

      const installedNow = await onboardingReadInstalledIds();
      installedNow.forEach((id) => state.installed.add(id));

      let installedCount = 0;
      let failedCount = 0;
      let current = 0;

      for (const entry of entries) {
        if (state.installed.has(entry.id)) continue;
        current += 1;
        hooks.onStart?.(entry, current, entries.length);
        const result = await sendAction("store_installScript", { repoId: entry.repoId, scriptMeta: entry.meta });
        if (result?.ok) {
          state.installed.add(entry.id);
          state.selected.delete(entry.id);
          state.failed.delete(entry.id);
          installedCount += 1;
          hooks.onSuccess?.(entry);
        } else {
          state.failed.add(entry.id);
          failedCount += 1;
          hooks.onError?.(entry, result?.error);
        }
        await saveDraft();
        updateChrome();
      }

      state.installing = false;
      await saveDraft();
      updateChrome();
      return { installed: installedCount, failed: failedCount };
    },
    finish,
  };

  function removeStep(stepEl) {
    const content = stepEl.querySelector(".onboarding-step-content");
    stepEl.remove();
    if (content) void destroySimplebar(content);
  }

  async function mountStep(direction) {
    const previous = activeStep;
    if (previous) {
      previous.classList.remove("is-active");
      if (direction) {
        previous.style.transform = `translateX(${direction > 0 ? -18 : 18}px)`;
        previous.style.pointerEvents = "none";
        setTimeout(() => removeStep(previous), shouldAnimate() ? 260 : 0);
      } else {
        removeStep(previous);
      }
    }

    const stepEl = await onboardingBuildStep(controller);
    if (direction) {
      stepEl.style.transform = `translateX(${direction > 0 ? 18 : -18}px)`;
      shell.stage.appendChild(stepEl);
      // Force the starting transform to be committed so the transition runs.
      void stepEl.offsetWidth;
      stepEl.style.transform = "";
    } else {
      shell.stage.appendChild(stepEl);
    }
    stepEl.classList.add("is-active");
    activeStep = stepEl;

    const content = stepEl.querySelector(".onboarding-step-content");
    if (content) void activateSimpleBar(content);

    updateChrome();
    setTimeout(() => stepEl.querySelector(".onboarding-title")?.focus({ preventScroll: true }), direction && shouldAnimate() ? 240 : 0);
  }

  function goTo(next) {
    if (closed || state.installing) return;
    const steps = onboardingStepIds(state);
    if (next < 0 || next >= steps.length) return;
    const currentId = steps[state.step];
    const runtimeIndex = steps.indexOf("runtime");
    if (next > runtimeIndex && !state.mode) return;
    if (currentId === "hostPermission" && next > state.step && !state.hostPermissionGranted) return;
    if (steps[next] === "platform" && state.mode === "default" && state.runtimeConnected === true && next > state.step) next += 1;
    if (next >= steps.length) return;

    const direction = next > state.step ? 1 : next < state.step ? -1 : 0;
    state.onLeaveStep?.();
    state.onLeaveStep = null;
    state.step = next;
    saveDraft();
    mountStep(direction);
  }

  shell.primaryBtn.addEventListener("click", async () => {
    if (closed || state.installing) return;
    const stepId = currentStepId();
    if (stepId === "welcome" || stepId === "language" || stepId === "platform") return goTo(state.step + 1);
    if (stepId === "hostPermission") {
      if (state.hostPermissionGranted) goTo(state.step + 1);
      return;
    }
    if (stepId === "userScripts") return goTo(state.step + 1);
    if (stepId === "runtime") {
      if (state.mode) goTo(state.step + 1);
      return;
    }
    if (stepId === "activities") return await state.activitiesView?.onPrimary();
    return await finish();
  });

  shell.backBtn.addEventListener("click", () => {
    if (state.step > 0) goTo(state.step - 1);
  });

  goTo(state.step);
  return flow;
}

async function onboardingBuildStep(controller) {
  const { state } = controller;
  const stepId = onboardingStepIds(state)[state.step] || "welcome";
  if (stepId === "welcome") return onboardingRenderWelcome();
  if (stepId === "language") return onboardingRenderLanguage(controller);
  if (stepId === "hostPermission") return onboardingRenderHostPermission(controller);
  if (stepId === "userScripts") return onboardingRenderUserScripts(controller);
  if (stepId === "runtime") return onboardingRenderRuntime(controller);
  if (stepId === "platform") return await onboardingRenderPlatform(controller);
  if (stepId === "activities") return onboardingRenderActivities(controller);
  return onboardingRenderDone(controller);
}

function onboardingCreateShell() {
  const overlay = document.createElement("div");
  overlay.id = "onboardingOverlay";
  overlay.className = "onboarding";
  overlay.setAttribute("role", "dialog");

  const header = document.createElement("div");
  header.className = "onboarding-header";

  const brand = document.createElement("div");
  brand.className = "onboarding-brand";

  const logo = document.createElement("img");
  logo.className = "onboarding-logo";
  logo.setAttribute("aria-hidden", "true");
  logo.src = browser.runtime.getURL("icons/48x48.png");
  logo.alt = "";

  const brandName = document.createElement("span");
  brandName.textContent = "Web Presence";
  brand.append(logo, brandName);

  const stepLabel = document.createElement("span");
  stepLabel.className = "onboarding-step-label";
  header.append(brand, stepLabel);

  const progress = document.createElement("div");
  progress.className = "onboarding-progress";
  progress.setAttribute("role", "progressbar");
  progress.setAttribute("aria-valuemin", "1");
  progress.setAttribute("aria-valuemax", String(ONBOARDING_MAX_STEPS));

  const segments = [];
  for (let index = 0; index < ONBOARDING_MAX_STEPS; index++) {
    const segment = document.createElement("span");
    segment.className = "onboarding-progress-segment";
    const fill = document.createElement("span");
    fill.className = "onboarding-progress-fill";
    segment.appendChild(fill);
    progress.appendChild(segment);
    segments.push(segment);
  }

  const stage = document.createElement("div");
  stage.className = "onboarding-stage";

  const footer = document.createElement("div");
  footer.className = "onboarding-footer";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "btn btn-ghost onboarding-back";
  backBtn.textContent = i18n.t("button.back");

  const primaryBtn = document.createElement("button");
  primaryBtn.type = "button";
  primaryBtn.className = "btn btn-primary onboarding-primary";

  const error = document.createElement("p");
  error.className = "onboarding-error";
  error.hidden = true;
  error.setAttribute("role", "alert");

  footer.append(backBtn, primaryBtn);
  overlay.append(header, progress, stage, footer, error);

  return { overlay, stage, stepLabel, segments, progress, backBtn, primaryBtn, error };
}

async function onboardingReadInstalledIds() {
  const { userScriptsList = [] } = await browser.storage.local.get("userScriptsList").catch(() => ({}));
  const ids = new Set();
  for (const script of userScriptsList) {
    for (const value of [script?.id, script?.storeScriptId]) {
      if (typeof value !== "string" || !value) continue;
      ids.add(value);
      if (wpIsEncoded(value)) ids.add(wpDecodeField(value));
    }
  }
  return ids;
}
