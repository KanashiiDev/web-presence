const TE_SECTION_PARAM = "section";
const TE_LANG_PARAM = "lang";
const TE_HOME_SECTION = "home";
const TE_STATUS = { UNTRANSLATED: "untranslated", TRANSLATED: "translated", OUTDATED: "outdated", PR_PENDING: "prPending" };
const TE_STATUS_BY_LABEL = { Untranslated: TE_STATUS.UNTRANSLATED, Translated: TE_STATUS.TRANSLATED, Outdated: TE_STATUS.OUTDATED, "PR Pending": TE_STATUS.PR_PENDING };
// Values are flagsapi.com country codes (ISO 3166-1 alpha-2), not language codes.
const TE_FLAG_CODE_BY_LANG = {
  be: "BY",
  bn: "BD",
  cs: "CZ",
  da: "DK",
  el: "GR",
  en: "GB",
  et: "EE",
  fa: "IR",
  fil: "PH",
  he: "IL",
  hi: "IN",
  hy: "AM",
  ja: "JP",
  ka: "GE",
  ko: "KR",
  ms: "MY",
  my: "MM",
  nb: "NO",
  ne: "NP",
  nn: "NO",
  sl: "SI",
  sq: "AL",
  sr: "RS",
  sv: "SE",
  ta: "LK",
  uk: "UA",
  vi: "VN",
  zh: "CN",
};
const teCollator = typeof Intl !== "undefined" && Intl.Collator ? new Intl.Collator() : null;

const teState = {
  languages: [],
  rows: [],
  filter: "all",
  query: "",
  sort: "asc",
  currentLang: "",
  currentFile: "",
  saveTimer: null,
  saveGeneration: 0,
  saveChain: Promise.resolve(),
  lastSaveError: null,
  prError: "",
  draftWarning: "",
  draftWarningKeys: [],
  freshness: null,
  conflictsExpanded: false,
  dataVersion: 0,
  visibleSignature: "",
  searchTimer: null,
  editingKey: "",
  bannerVersion: -1,
  conflictBannerDismissed: false,
  submitPreviewBusy: false,
  targetFromFallback: false,
  pendingRefreshAfterEdit: false,
};

const teElements = {
  sidebar: document.getElementById("sidebar"),
  languageSelect: document.getElementById("languageSelect"),
  fileSelect: document.getElementById("fileSelect"),
  searchInput: document.getElementById("searchInput"),
  searchResetBtn: document.getElementById("searchInputResetBtn"),
  sortSelect: document.getElementById("sortSelect"),
  filterTabs: document.getElementById("filterTabs"),
  conflictBanner: document.getElementById("conflictBanner"),
  nextUntranslatedBtn: document.getElementById("nextUntranslatedBtn"),
  reloadBtn: document.getElementById("reloadBtn"),
  exportLocaleBtn: document.getElementById("exportLocaleBtn"),
  importLocaleBtn: document.getElementById("importLocaleBtn"),
  downloadSourceBtn: document.getElementById("downloadSourceBtn"),
  importLocaleInput: document.getElementById("importLocaleInput"),
  submitBtn: document.getElementById("submitBtn"),
  cancelBtn: document.getElementById("teCancelBtn"),
  progressText: document.getElementById("progressText"),
  progressFill: document.getElementById("progressFill"),
  progressOutdated: document.getElementById("progressOutdated"),
  progressPending: document.getElementById("progressPending"),
  documentTitle: document.getElementById("documentTitle"),
  backBtn: document.getElementById("teBackBtn"),
  home: document.getElementById("teHome"),
  homeList: document.getElementById("teHomeList"),
  homeListContent: document.getElementById("teHomeListContent"),
  editorContent: document.getElementById("teEditorContent"),
  saveStatus: document.getElementById("saveStatus"),
  viewport: document.getElementById("tableViewport"),
  spacer: document.getElementById("tableSpacer"),
  emptyState: document.getElementById("emptyState"),
  viewTabs: document.getElementById("viewTabs"),
  editorView: document.getElementById("editorView"),
  discussionsView: document.getElementById("discussionsView"),
  discCategoryFilter: document.getElementById("discCategoryFilter"),
  discList: document.getElementById("discList"),
  discListContent: document.getElementById("discListContent"),
  discDetail: document.getElementById("discDetail"),
  discDetailContent: document.getElementById("discDetailContent"),
  discPagination: document.getElementById("discPagination"),
  discNewBtn: document.getElementById("discNewBtn"),
  discRefreshBtn: document.getElementById("discRefreshBtn"),
};

const TE_QA_NAME_KEYS = {
  "placeholder-integrity": "translationEditor.qa.name.placeholder",
  "special-token-integrity": "translationEditor.qa.name.token",
  "whitespace-integrity": "translationEditor.qa.name.whitespace",
  "double-space": "translationEditor.qa.name.doubleSpace",
  capitalization: "translationEditor.qa.name.capitalization",
  "ending-punctuation": "translationEditor.qa.name.punctuation",
  length: "translationEditor.qa.name.length",
  "source-freshness": "translationEditor.qa.name.freshness",
};

const teQaTooltipState = { openTimer: null, closeTimer: null, badge: null, element: null };

const teTable = new TranslationVirtualTable({
  viewport: teElements.viewport,
  spacer: teElements.spacer,
  rowHeight: 42,
  createRow: teCreateRow,
  isPinned: (row) => row.key === teState.editingKey,
});

const TE_LAST_LANG_KEY = "translationEditor.lastLang";

let teSortTom = null;
let teDiscCategoryTom = null;

const TE_PENDING_POLL_MS = 15 * 1000;
const TE_PENDING_POLL_MAX_MS = 60 * 1000;
let tePendingPollTimer = null;
let tePendingPollDelay = TE_PENDING_POLL_MS;
let tePendingPollActive = false;
let tePollTargetFromFallback = false;
let tePollDraftKey = null;
let tePollAppliedKey = null;
let tePollBusy = false;

async function teFinishAppliedRefresh(editingFile = "") {
  const appliedKey = tePollAppliedKey;
  if (!appliedKey) return true;
  try {
    // A verified result means the published files changed. Bypass the
    // background locale cache, which may still hold the old snapshot.
    teState.languages = await teLoadGithubLanguages(true, true);
    await teRefreshLanguageDraftStats(teState.languages);
    if (teIsHomeActive()) teRenderHome();
    else if (!teState.editingKey || appliedKey !== editingFile) await teLoadCurrentFile(true);
    else teState.pendingRefreshAfterEdit = true;
    tePollAppliedKey = null;
    return true;
  } catch (_err) {
    return false;
  }
}

async function tePollPendingSubmissions() {
  // Hidden tabs do no network work; visibilitychange triggers an immediate
  // catch-up round when the editor becomes visible again.
  if (document.hidden || teIsHomeActive() || tePollBusy) return true;
  tePollBusy = true;
  try {
    const drafts = await teLoadAllDrafts();
    const submittedEntry = Object.entries(drafts || {}).find(([, draft]) => draft?.status === "submitted" && draft?.submissionIds?.length);
    const submitted = submittedEntry?.[1];
    if (submittedEntry) tePollDraftKey = teParseDraftKey(submittedEntry[0]);
    const editingFile = teState.currentLang && teState.currentFile ? `${teState.currentLang}/${teState.currentFile}` : "";
    // A previously applied result still needs a UI refresh even after its
    // draft is gone. Keep the poll alive until that refresh succeeds.
    if (tePollAppliedKey && !submitted && !(await teFinishAppliedRefresh(editingFile))) return true;
    // Keep polling after the draft is cleared until the manifest snapshot
    // actually contains the published language files.
    const hasPending = !!submitted || teState.targetFromFallback || tePollTargetFromFallback || !!tePollAppliedKey;
    if (!hasPending) {
      tePendingPollActive = false;
      tePollTargetFromFallback = false;
      tePollDraftKey = null;
      if (tePendingPollTimer) clearTimeout(tePendingPollTimer);
      tePendingPollTimer = null;
      tePendingPollDelay = TE_PENDING_POLL_MS;
      return false;
    }
    tePendingPollActive = true;
    // Back off while a submission stays pending: 15s -> 30s -> 60s.
    tePendingPollDelay = Math.min(tePendingPollDelay * 2, TE_PENDING_POLL_MAX_MS);
    // Only skip when the poll target is the file being edited; a submitted
    // draft for another file can still be resolved in the background.
    if (teState.editingKey && tePollDraftKey && `${tePollDraftKey.lang}/${tePollDraftKey.file}` === editingFile) return true;
    await teCommitPendingSave();
    await teLoadCurrentFile(false, true, submitted?.prNumber || null, tePollDraftKey, true);
    if (tePollAppliedKey && !(await teFinishAppliedRefresh(editingFile))) return true;
    return true;
  } catch (_err) {
    // Transient network errors: the next tick retries.
  } finally {
    tePollBusy = false;
  }
}

function teSchedulePendingPoll(delay = tePendingPollDelay) {
  if (tePendingPollTimer) clearTimeout(tePendingPollTimer);
  const wait = Math.max(delay, teRateLimitPollDelay());
  tePendingPollTimer = setTimeout(async () => {
    tePendingPollTimer = null;
    let keepPolling = true;
    try {
      keepPolling = await tePollPendingSubmissions();
    } catch (_err) {
      keepPolling = true;
    }
    if (keepPolling) teSchedulePendingPoll();
  }, wait);
}

function teStartPendingPolling() {
  tePendingPollDelay = TE_PENDING_POLL_MS;
  teSchedulePendingPoll(TE_PENDING_POLL_MS);
}

function teBindEvents() {
  if (typeof TomSelect !== "undefined" && !teSortTom) {
    teSortTom = new TomSelect(teElements.sortSelect, teSimpleTomConfig());
  }
  if (typeof TomSelect !== "undefined" && !teDiscCategoryTom && teElements.discCategoryFilter) {
    teDiscCategoryTom = new TomSelect(teElements.discCategoryFilter, {
      ...teSimpleTomConfig(),
      allowEmptyOption: true,
      placeholder: i18n.t("translationEditor.discussions.allCategories"),
    });
  }
  teElements.languageSelect.addEventListener("change", async () => {
    await teCommitPendingSave();
    teFillFileSelect();
    teLoadCurrentFile();
    teReplaceUrl(false, teNormalizeLang(teElements.languageSelect.value), false);
  });
  teElements.fileSelect.addEventListener("change", async () => {
    await teCommitPendingSave();
    teLoadCurrentFile();
  });
  teElements.searchInput.addEventListener("input", () => {
    teState.query = teElements.searchInput.value.trim();
    teElements.searchResetBtn?.classList.toggle("filter-active", !!teState.query);
    clearTimeout(teState.searchTimer);
    teState.searchTimer = setTimeout(teRender, 100);
  });
  teElements.searchResetBtn?.addEventListener("click", () => {
    teElements.searchInput.value = "";
    teState.query = "";
    teElements.searchResetBtn.classList.remove("filter-active");
    clearTimeout(teState.searchTimer);
    teRender();
    teElements.searchInput.focus();
  });
  teElements.sortSelect.addEventListener("change", () => {
    teState.sort = teElements.sortSelect.value;
    teRender();
  });
  teElements.reloadBtn.addEventListener("click", async () => {
    await teCommitPendingSave();
    teLoadCurrentFile(true);
  });
  teElements.nextUntranslatedBtn.addEventListener("click", teGoToNextUntranslated);
  teElements.exportLocaleBtn?.addEventListener("click", async () => {
    try {
      await teExportLocaleFile();
    } catch (err) {
      await showAlert(i18n.t("translationEditor.loadError", { error: err.message }));
    }
  });
  teElements.downloadSourceBtn?.addEventListener("click", async () => {
    try {
      await teDownloadSourceFile();
    } catch (err) {
      await showAlert(i18n.t("translationEditor.loadError", { error: err.message }));
    }
  });
  teElements.importLocaleBtn?.addEventListener("click", () => teElements.importLocaleInput?.click());
  teElements.importLocaleInput?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      await teImportLocaleFile(file);
    } catch (err) {
      await showAlert(i18n.t("translationEditor.importModal.invalidFile", { error: err.message }));
    }
  });
  teElements.submitBtn.addEventListener("click", teOpenSubmitPreview);
  teElements.cancelBtn?.addEventListener("click", teCancelChanges);
  teElements.backBtn?.addEventListener("click", teGoHome);
  document.getElementById("btnGithubSettings")?.addEventListener("click", teOnGithubSettingsClick);

  teElements.filterTabs.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-filter]");
    if (tab) teSetFilter(tab.dataset.filter);
  });

  teElements.viewTabs?.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-view]");
    if (!tab) return;
    teSwitchView(tab.dataset.view);
  });
  teElements.discCategoryFilter?.addEventListener("change", () => {
    teMainDiscState.categoryId = teElements.discCategoryFilter.value;
    teLoadDiscussionsPage({ reset: true }).catch((err) => {
      if (typeof logError === "function") logError("[Translation Editor]: discussion page failed", err);
    });
  });
  teElements.discNewBtn?.addEventListener("click", () => {
    const logNewError = (err) => {
      if (typeof logError === "function") logError("[Translation Editor]: new discussion failed", err);
    };
    teRunWhenAuthenticated(teShowNewDiscussionModal, logNewError).catch(logNewError);
  });
  // Flush the debounced draft when the page is hidden or closed, otherwise the
  // last 250 ms of typing is lost.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (teState.saveTimer) teCommitPendingSave();
      return;
    }
    // Visible again: run a catch-up round regardless of whether an earlier
    // tick managed to mark polling active (a hidden tick may never have run).
    if (tePendingPollTimer) clearTimeout(tePendingPollTimer);
    tePendingPollTimer = null;
    tePollPendingSubmissions()
      .then((keepPolling) => {
        if (keepPolling) teSchedulePendingPoll();
      })
      .catch(() => teSchedulePendingPoll());
  });
  window.addEventListener("pagehide", () => {
    if (teState.saveTimer) teCommitPendingSave();
    tePendingPollActive = false;
    if (tePendingPollTimer) clearTimeout(tePendingPollTimer);
    tePendingPollTimer = null;
  });
  window.addEventListener("popstate", async () => {
    await teCommitPendingSave();
    await teApplyRoute();
  });

  teElements.discRefreshBtn?.addEventListener("click", async () => {
    try {
      await teLoadDiscussionCategories();
    } catch (err) {
      teRenderDiscListContent(teDiscStatusNode(teDiscErrorMessage(err), "error"));
      return;
    }
    await teLoadDiscussionsPage({ reset: true });
  });
}

function teHasUnsavedChanges() {
  return teState.rows.some((row) => !row.prPending && row.edited);
}

function teUpdateCancelBtnVisibility() {
  if (!teElements.cancelBtn) return;
  teElements.cancelBtn.hidden = !teHasUnsavedChanges();
}

async function teCancelChanges() {
  if (!teHasUnsavedChanges()) return;
  teState.rows.forEach((row) => {
    if (!row.prPending && row.edited) teRestoreRowTarget(row);
  });
  teRender();
  teScheduleSave();
  await teCommitPendingSave();
  teUpdateCancelBtnVisibility();
}

async function teInitializeEditor() {
  const showHome = teIsHomeActive();
  const homeSpinner = showHome ? createSpinner() : null;
  if (homeSpinner) {
    teSetViewVisibility(true);
    teElements.homeList.appendChild(homeSpinner);
  }
  await i18n.load("extension");
  await loadParserDisplayLocales();
  applyTranslations();
  initApplyAttrs();
  initStorageListener();
  try {
    await teRefreshGithubAuthBadge();
  } catch (_err) {
    // Auth badge is decorative; locale loading must still proceed.
  }
  applyTsPlugins();
  teBindEvents();
  teElements.searchResetBtn?.appendChild(createSVG(svg_paths.crossIconPaths));
  teElements.backBtn?.appendChild(createSVG(svg_paths.backIconPaths));
  await activateSimpleBar(teElements.sidebar);
  await activateSimpleBar(teElements.viewport)
    .then(() => teTable.render())
    .catch(() => {});
  try {
    teState.languages = await teLoadGithubLanguages();
  } catch (err) {
    const message = i18n.t("translationEditor.languagesError", { error: err.message });
    if (showHome) {
      homeSpinner?.remove();
      teSetViewVisibility(true);
      teElements.homeList.replaceChildren();
      const error = document.createElement("div");
      error.className = "te-home-empty";
      error.textContent = message;
      teElements.homeList.appendChild(error);
      return;
    }
    teElements.emptyState.textContent = message;
    teElements.emptyState.style.display = "";
    return;
  }
  teFillSelects();
  const route = teReadRoute();
  let initialLang = route.lang && teState.languages.some((entry) => entry.lang === route.lang) ? route.lang : "";
  if (!initialLang) {
    try {
      initialLang = await teLoadLastLang();
    } catch (_err) {
      // Fall back to the default selection when stored state is unavailable.
    }
  }
  if (initialLang && teState.languages.some((entry) => entry.lang === initialLang)) teSetLanguageSelect(initialLang);
  await teApplyRoute();
  homeSpinner?.remove();
  teStartPendingPolling();
}

const removeLoadingOverlay = showPageLoadingOverlay();

window.addEventListener("load", async () => {
  teSetSidebarBusy(true);
  try {
    await teInitializeEditor();
  } finally {
    teSetSidebarBusy(false);
    removeLoadingOverlay();
  }
});
