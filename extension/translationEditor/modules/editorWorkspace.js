let teSidebarBusyCount = 0;
let teSidebarDisabledSnapshot = null;
let teLanguageTom = null;
let teFileTom = null;

function teRowMatchesFilter(row, filter, query = "") {
  // Keep the row being edited visible even if the edited text no longer
  // matches the active search/filter; it is re-evaluated on blur.
  if (row.key === teState.editingKey) return true;
  if (filter === "untranslated" && row.status !== "Untranslated") return false;
  if (filter === "translated" && row.status !== "Translated") return false;
  if (filter === "outdated" && row.status !== "Outdated") return false;
  if (filter === "pr-pending" && row.status !== "PR Pending") return false;
  if (filter === "qa-issues" && !teRowHasQaIssues(row)) return false;
  if (!query) return true;
  return (
    row.key.toLowerCase().includes(query) ||
    row.source.toLowerCase().includes(query) ||
    row.target.toLowerCase().includes(query) ||
    row.prValue.toLowerCase().includes(query)
  );
}

function teGetVisibleRows() {
  const query = teState.query.toLowerCase();
  const filtered = teState.rows.filter((row) => teRowMatchesFilter(row, teState.filter, query));

  const compare = (a, b) => (teCollator ? teCollator.compare(a.key, b.key) : a.key.localeCompare(b.key));
  filtered.sort(teState.sort === "asc" ? compare : (a, b) => compare(b, a));
  return filtered;
}

function teUpdateProgress() {
  const total = teState.rows.length;
  const counts = { Translated: 0, Outdated: 0, "PR Pending": 0, Untranslated: 0 };
  teState.rows.forEach((row) => {
    if (Object.prototype.hasOwnProperty.call(counts, row.status)) counts[row.status]++;
    else counts.Untranslated++;
  });
  const percent = teCappedPercent(counts.Translated, total);
  const width = (count) => (total ? `${(count / total) * 100}%` : "0%");
  teElements.progressText.textContent = i18n.t("translationEditor.progress", { translated: counts.Translated, total, percent });
  // Every segment uses the same denominator, so the bar and the label agree.
  teElements.progressFill.style.width = width(counts.Translated);
  teElements.progressOutdated.style.width = width(counts.Outdated);
  teElements.progressPending.style.width = width(counts["PR Pending"]);
}

function teUpdateFilterCounts() {
  const counts = { all: teState.rows.length, untranslated: 0, translated: 0, outdated: 0, "pr-pending": 0, "qa-issues": 0 };
  teState.rows.forEach((row) => {
    const statusKey = TE_STATUS_BY_LABEL[row.status];
    if (statusKey) counts[statusKey === TE_STATUS.PR_PENDING ? "pr-pending" : statusKey]++;
    if (teRowHasQaIssues(row)) counts["qa-issues"]++;
  });
  Object.entries(counts).forEach(([filter, count]) => {
    const badge = teElements.filterTabs.querySelector(`[data-filter="${filter}"] .te-count`);
    if (badge) badge.textContent = count;
  });
}

async function teSaveLastLang(lang) {
  try {
    await browser.storage.local.set({ [TE_LAST_LANG_KEY]: lang });
  } catch (_err) {
    // Remembering the language is a convenience; never block loading.
  }
}

async function teLoadLastLang() {
  try {
    const stored = await browser.storage.local.get(TE_LAST_LANG_KEY);
    return stored?.[TE_LAST_LANG_KEY] || "";
  } catch (_err) {
    return "";
  }
}

function teSetSaveStatus(status) {
  teElements.saveStatus.textContent = teSaveStatusLabel(status);
  teElements.saveStatus.className = `save-status ${status === "Save failed" ? "failed" : status === "Saving" ? "saving" : ""}`;
}

function teSetSidebarBusy(busy) {
  if (busy) {
    if (teSidebarBusyCount++ === 0) {
      teSidebarDisabledSnapshot = new Map();
      teElements.sidebar?.querySelectorAll("button").forEach((button) => {
        teSidebarDisabledSnapshot.set(button, button.disabled);
        button.disabled = true;
      });
    }
    return;
  }
  if (teSidebarBusyCount > 0) teSidebarBusyCount--;
  if (teSidebarBusyCount || !teSidebarDisabledSnapshot) return;
  teSidebarDisabledSnapshot.forEach((disabled, button) => {
    if (button.isConnected) button.disabled = disabled;
  });
  teSidebarDisabledSnapshot = null;
}

async function teRefreshSubmitCount() {
  if (!teState.currentLang) return;
  const drafts = await teLoadAllDrafts();
  const prefix = `${teState.currentLang}/`;
  let count = 0;
  for (const [key, draft] of Object.entries(drafts)) {
    if (!key.startsWith(prefix) || draft.status === "submitted" || !draft.entries) continue;
    count += Object.values(draft.entries).filter(Boolean).length;
  }
  teElements.submitBtn.textContent = count ? `${i18n.t("translationEditor.submit")} | ${count}` : i18n.t("translationEditor.submit");
}

function teBuildDraftEntries() {
  return teBuildDraftEntriesFromRows(teState.rows);
}

function teFlushDraft() {
  // An empty row set means a failed/aborted load. Never overwrite a draft with {}.
  if (!teState.currentLang || !teState.currentFile || !teState.rows.length) return Promise.resolve();
  const { currentLang, currentFile } = teState;
  const entries = teBuildDraftEntries();
  const generation = teState.saveGeneration;
  teSetSaveStatus("Saving");
  teState.saveChain = teState.saveChain
    .then(() => teSaveDraft(currentLang, currentFile, entries))
    .then(async () => {
      teState.lastSaveError = null;
      if (generation === teState.saveGeneration) teSetSaveStatus("Saved");
      await teRefreshSubmitCount();
    })
    .catch((err) => {
      // Keep the chain resolved so later saves can still be attempted, but
      // expose the failure to callers instead of implying success.
      teState.lastSaveError = err;
      if (generation === teState.saveGeneration) teSetSaveStatus("Save failed");
    });
  return teState.saveChain;
}

function teScheduleSave() {
  teState.saveGeneration++;
  teSetSaveStatus("Saving");
  clearTimeout(teState.saveTimer);
  teState.saveTimer = setTimeout(() => {
    teState.saveTimer = null;
    teFlushDraft();
  }, 250);
}

async function teCommitPendingSave() {
  if (!teState.saveTimer) {
    await teState.saveChain;
  } else {
    clearTimeout(teState.saveTimer);
    teState.saveTimer = null;
    await teFlushDraft();
  }
  return !teState.lastSaveError;
}

function tePendingFreshnessKeys() {
  const freshness = teState.freshness;
  const confirmed = (key) => teState.rows.some((row) => row.key === key && row.reconfirmed);
  // A local draft for a key resolves the repository-side flag until the
  // processor accepts the submission, even if the draft is not submitted yet.
  const translated = (key) => teState.rows.some((row) => row.key === key && row.edited && !!row.target);
  return {
    missing: (freshness?.missingKeys || []).filter((key) => !confirmed(key) && !translated(key)),
    outdated: (freshness?.outdatedKeys || []).filter((key) => !confirmed(key) && !translated(key)),
    unverified: (freshness?.unverifiedKeys || []).filter((key) => !confirmed(key) && !translated(key)),
  };
}

// Processor statuses are technical tokens. Map them to user-facing text;
// unknown statuses keep their raw value so nothing is hidden.
function teSubmitStatusText(status) {
  const value = String(status || "unknown");
  if (value === "conflict" || value.startsWith("partial-conflict")) {
    return i18n.t("translationEditor.submitStatus.conflict");
  }
  if (value === "needs-review" || value.startsWith("partial-needs-review")) {
    return i18n.t("translationEditor.submitStatus.needsReview");
  }
  const exact = {
    rejected: "translationEditor.submitStatus.rejected",
    unverified: "translationEditor.submitStatus.unverified",
    error: "translationEditor.submitStatus.error",
  }[value];
  return exact ? i18n.t(exact) : i18n.t("translationEditor.submitStatus.other", { key: value });
}

// Defensive extraction of "Keys not applied" bullets. Returns null when the
// expected section is absent so callers can fall back to the raw detail.
function teParseResultKeys(detail) {
  try {
    const text = String(detail || "");
    if (!/<!--\s*submission-result:/.test(text)) return null;
    const section = /Keys not applied:\s*([\s\S]*?)(?:\n\s*\n|$)/.exec(text);
    if (!section) return null;
    const keys = section[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^-\s+/.test(line))
      .map((line) => line.replace(/^-\s+/, "").replace(/`/g, "").trim())
      .filter(Boolean);
    return keys.length ? keys : null;
  } catch (_err) {
    return null;
  }
}

function teSetFilter(filter) {
  teState.filter = filter;
  if (filter === "all" && teState.conflictBannerDismissed) {
    teState.conflictBannerDismissed = false;
    teState.bannerVersion = -1;
  }
  teElements.filterTabs.querySelectorAll("[data-filter]").forEach((button) => button.classList.toggle("active", button.dataset.filter === filter));
  teRender();
}

function teConflictGroups() {
  const pending = tePendingFreshnessKeys();
  const groups = [];
  if (pending.missing.length)
    groups.push({
      title: i18n.t("translationEditor.conflicts.missingKeys"),
      keys: pending.missing,
      filter: "untranslated",
    });
  if (pending.outdated.length)
    groups.push({
      title: i18n.t("translationEditor.conflicts.freshness"),
      keys: pending.outdated,
      filter: "outdated",
    });
  if (pending.unverified.length)
    groups.push({
      title: i18n.t("translationEditor.conflicts.unverifiedKeys"),
      keys: pending.unverified,
      filter: "outdated",
    });
  if (teState.draftWarning) {
    groups.push({
      title: teState.draftWarning,
      keys: teState.draftWarningKeys?.length ? teState.draftWarningKeys : [],
      filter: "outdated",
    });
  }
  return groups;
}

function teUpdateConflictBanner() {
  const banner = teElements.conflictBanner;
  if (teState.conflictBannerDismissed) {
    banner.style.display = "none";
    return;
  }
  const groups = teConflictGroups();
  const hasPrConflicts = teState.rows.some((row) => row.prConflicts.length);
  if (!teState.prError && !groups.length && !hasPrConflicts) {
    banner.style.display = "none";
    return;
  }

  banner.replaceChildren();

  if (teState.prError) {
    const header = document.createElement("div");
    header.className = "te-conflict-header";
    const title = document.createElement("div");
    title.className = "te-conflict-title";
    title.textContent = i18n.t("translationEditor.prError", { error: teState.prError });
    header.appendChild(title);
    banner.appendChild(header);
    banner.classList.remove("collapsed");
    banner.style.display = "";
    return;
  }

  if (!hasPrConflicts && groups.length) {
    const details = document.createElement("div");
    details.className = "te-conflict-details";
    groups.forEach(({ title, keys, filter }) => {
      const group = document.createElement("div");
      group.className = "te-conflict-group";
      const heading = document.createElement("div");
      heading.className = "te-conflict-group-title";
      heading.textContent = title;
      group.appendChild(heading);
      if (filter) {
        const redirect = document.createElement("span");
        redirect.className = "te-conflict-group-redirect";
        redirect.dataset.filter = filter;
        redirect.appendChild(createSVG(svg_paths.redirectIconPaths));
        redirect.addEventListener("click", () => {
          teState.conflictBannerDismissed = true;
          banner.style.display = "none";
          teSetFilter(filter);
        });
        group.appendChild(redirect);
      } else if (keys.length) {
        const keyLine = document.createElement("div");
        keyLine.className = "te-conflict-group-keys";
        keyLine.textContent = keys.slice(0, 8).join(", ") + (keys.length > 8 ? ` +${keys.length - 8}` : "");
        group.appendChild(keyLine);
      }
      details.appendChild(group);
    });
    banner.appendChild(details);
    banner.classList.remove("collapsed");
    banner.style.display = "";
    return;
  }

  const conflicts = teState.rows.filter((row) => row.prConflicts.length);
  if (!conflicts.length) {
    banner.style.display = "none";
    return;
  }

  const header = document.createElement("div");
  header.className = "te-conflict-header";
  const heading = document.createElement("div");
  heading.className = "te-conflict-heading";
  const title = document.createElement("span");
  title.className = "te-conflict-title";
  title.textContent = i18n.t("translationEditor.conflicts.title");
  const summary = document.createElement("span");
  summary.textContent = i18n.t("translationEditor.conflictTitle", { count: conflicts.length });
  heading.append(title, summary);
  const toggle = document.createElement("button");
  toggle.className = "btn btn-sm te-conflict-toggle";
  toggle.textContent = i18n.t(teState.conflictsExpanded ? "translationEditor.conflicts.hide" : "translationEditor.conflicts.show");
  toggle.addEventListener("click", () => {
    teState.conflictsExpanded = !teState.conflictsExpanded;
    banner.classList.toggle("collapsed", !teState.conflictsExpanded);
    toggle.textContent = i18n.t(teState.conflictsExpanded ? "translationEditor.conflicts.hide" : "translationEditor.conflicts.show");
  });
  header.append(heading, toggle);

  const details = document.createElement("div");
  details.className = "te-conflict-details";
  conflicts.slice(0, 20).forEach((row) => {
    const line = document.createElement("div");
    line.textContent = `${row.key}: `;
    row.prConflicts.forEach((pr) => {
      const link = document.createElement("a");
      link.href = pr.html_url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = `#${pr.number}`;
      line.appendChild(link);
    });
    details.appendChild(line);
  });

  banner.append(header, details);
  banner.classList.toggle("collapsed", !teState.conflictsExpanded);
  banner.style.display = "";
}

function teRender() {
  const visibleRows = teGetVisibleRows();
  if (visibleRows.length) {
    teElements.emptyState.style.display = "none";
  } else {
    teElements.emptyState.textContent = i18n.t("translationEditor.empty");
    teElements.emptyState.style.display = "";
  }
  const signature = `${teState.dataVersion}|${teState.filter}|${teState.sort}|${teState.query}|${visibleRows.length}`;
  if (signature !== teState.visibleSignature) {
    teState.visibleSignature = signature;
    teTable.setRows(visibleRows);
  }
  teUpdateProgress();
  teUpdateFilterCounts();
  if (teState.dataVersion !== teState.bannerVersion) {
    teState.bannerVersion = teState.dataVersion;
    teUpdateConflictBanner();
  }
  activateSimpleBar(teElements.viewport);
}

function teSyncDiscCategorySelect(value) {
  if (typeof TomSelect === "undefined" || !teDiscCategoryTom) return;
  teDiscCategoryTom.clearOptions(() => false);
  teDiscCategoryTom.sync();
  teDiscCategoryTom.setValue(value || "", true);
}

function teLanguageOption(entry) {
  const publishedNote = entry.published === false ? ` · ${i18n.t("translationEditor.language.unpublished")}` : "";
  return {
    value: entry.lang,
    text: `${entry.label} (${entry.lang}) · ${entry.progress}%${publishedNote}`,
    label: entry.label,
    lang: entry.lang,
    progress: String(entry.progress),
  };
}

function teLanguageOptionMarkup(data, escape) {
  return (
    '<div class="te-lang-option">' +
    `<span class="te-lang-name">${escape(data.label || data.text)}</span>` +
    `<span class="te-lang-code">${escape(data.lang || data.value)}</span>` +
    `<span class="te-lang-progress">${escape(data.progress || "0")}%</span>` +
    "</div>"
  );
}

function teFillSelects() {
  const select = teElements.languageSelect;
  select.replaceChildren();
  teState.languages.forEach((entry) => {
    const data = teLanguageOption(entry);
    const option = document.createElement("option");
    option.value = data.value;
    option.textContent = data.text;
    option.dataset.label = data.label;
    option.dataset.lang = data.lang;
    option.dataset.progress = data.progress;
    select.appendChild(option);
  });

  if (typeof TomSelect !== "undefined" && !teLanguageTom) {
    teLanguageTom = new TomSelect(select, {
      sortField: false,
      placeholder: i18n.t("translationEditor.language"),
      plugins: { simplebar: { isExtension: true } },
      render: {
        option: teLanguageOptionMarkup,
        item: teLanguageOptionMarkup,
      },
      onItemAdd() {
        this.close();
        this.blur();
      },
    });
  }

  teFillFileSelect();
}

function teSimpleTomConfig() {
  return {
    sortField: false,
    controlInput: null,
    plugins: { simplebar: { isExtension: true } },
  };
}

function teFillFileSelect() {
  const language = teState.languages.find((entry) => entry.lang === teElements.languageSelect.value);
  const select = teElements.fileSelect;
  select.replaceChildren();
  (language?.namespaces || []).forEach((namespace) => {
    const option = document.createElement("option");
    option.value = namespace;
    option.textContent = `${namespace}.json`;
    select.appendChild(option);
  });

  if (typeof TomSelect === "undefined") return;
  if (!teFileTom) {
    teFileTom = new TomSelect(select, teSimpleTomConfig());
    return;
  }
  const selected = select.value;
  teFileTom.clearOptions(() => false);
  teFileTom.sync();
  teFileTom.setValue(selected, true);
}

function teReadRoute() {
  const params = new URLSearchParams(window.location.search);
  return {
    home: params.get(TE_SECTION_PARAM) === TE_HOME_SECTION,
    lang: teNormalizeLang(params.get(TE_LANG_PARAM) || ""),
  };
}

function teIsHomeActive() {
  return teReadRoute().home;
}

function teBuildSearch(home, lang) {
  const params = new URLSearchParams();
  if (home) params.set(TE_SECTION_PARAM, TE_HOME_SECTION);
  else if (lang) params.set(TE_LANG_PARAM, teNormalizeLang(lang));
  const search = params.toString();
  return search ? `?${search}` : "";
}

function teReplaceUrl(home, lang, push) {
  const search = teBuildSearch(home, lang);
  if (search === window.location.search) return;
  const url = `${window.location.pathname}${search}`;
  if (push) history.pushState(null, "", url);
  else history.replaceState(null, "", url);
}

function teSetLanguageSelect(lang) {
  if (teLanguageTom) teLanguageTom.setValue(lang, true);
  else teElements.languageSelect.value = lang;
  teFillFileSelect();
}

function teLangFlagCode(lang) {
  const normalized = teNormalizeLang(lang);
  return TE_FLAG_CODE_BY_LANG[normalized] || normalized.split("-").pop().toUpperCase();
}

function teCreateOverviewCard({ name, code, flagCode = "", progress, words, publishedProgress, badge, onSelect }) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "te-home-lang";
  const percent = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  const wordCount = Math.max(0, Math.round(Number(words) || 0));

  const head = document.createElement("div");
  head.className = "te-home-lang-head";
  const nameEl = document.createElement("span");
  nameEl.className = "te-home-lang-name";
  nameEl.textContent = name;
  const percentEl = document.createElement("span");
  percentEl.className = "te-home-lang-percent";
  percentEl.textContent = `${percent}%`;
  if (flagCode) {
    const flagEl = document.createElement("img");
    flagEl.className = "te-home-lang-flag";
    flagEl.alt = "";
    flagEl.addEventListener("error", () => flagEl.remove());
    flagEl.src = `https://flagsapi.com/${teLangFlagCode(flagCode)}/flat/24.png`;
    head.append(flagEl, nameEl, percentEl);
  } else {
    head.append(nameEl, percentEl);
  }

  const codeEl = document.createElement("div");
  codeEl.className = "te-home-lang-code";
  codeEl.textContent = code;

  const track = document.createElement("div");
  track.className = "te-home-progress";
  const fill = document.createElement("div");
  fill.className = "te-home-progress-fill";
  fill.style.width = `${percent}%`;
  track.appendChild(fill);

  const meta = document.createElement("div");
  meta.className = "te-home-lang-meta";
  const wordsLabel = document.createElement("span");
  wordsLabel.textContent = i18n.t("translationEditor.home.wordsRemaining", { count: wordCount.toLocaleString() });
  meta.appendChild(wordsLabel);
  if (typeof publishedProgress === "number") {
    const published = Math.max(0, Math.min(100, Math.round(publishedProgress)));
    if (published !== percent) {
      const publishedEl = document.createElement("span");
      publishedEl.className = "te-home-lang-published";
      publishedEl.textContent = i18n.t("translationEditor.home.publishedProgress", { percent: published });
      publishedEl.title = i18n.t("translationEditor.home.publishedHint");
      meta.appendChild(publishedEl);
    }
  }
  if (badge) {
    const badgeEl = document.createElement("span");
    badgeEl.className = "te-home-lang-badge";
    badgeEl.textContent = badge;
    meta.appendChild(badgeEl);
  }

  card.append(head, codeEl, track, meta);
  card.addEventListener("click", onSelect);
  return card;
}

function teRenderHome() {
  const list = teElements.homeListContent;
  if (!list) return;
  list.replaceChildren();
  if (!teState.languages.length) {
    const empty = document.createElement("div");
    empty.className = "te-home-empty";
    empty.textContent = i18n.t("translationEditor.home.empty");
    list.appendChild(empty);
    return;
  }
  teState.languages.forEach((entry) => {
    const card = teCreateOverviewCard({
      name: entry.label || entry.lang,
      code: entry.lang,
      flagCode: entry.lang,
      progress: entry.progress,
      words: entry.wordsRemaining,
      publishedProgress: entry.publishedProgress,
      badge: entry.published === false ? i18n.t("translationEditor.language.unpublished") : "",
      onSelect: () => teShowFileModal(entry),
    });
    card.dataset.lang = entry.lang;
    list.appendChild(card);
  });
}

async function teOpenLanguage(lang, namespace = "") {
  await teCommitPendingSave();
  teReplaceUrl(false, lang, true);
  await teApplyRoute(namespace);
}

function teSetViewVisibility(home) {
  document.body.dataset.teView = home ? "home" : "editor";
  teElements.home.hidden = !home;
  teElements.editorContent.hidden = home;
}

async function teApplyRoute(namespace = "") {
  const { home, lang } = teReadRoute();
  teSetViewVisibility(home);
  // Restores the editor layout after Discussions and re-measures the virtual
  // table once the workspace is visible again.
  teShowEditorView();
  if (home) {
    await teRefreshLanguageDraftStats(teState.languages);
    teRenderHome();
    activateSimpleBar("teHomeList");
    return;
  }
  if (lang && teState.languages.some((entry) => entry.lang === lang) && lang !== teElements.languageSelect.value) {
    teSetLanguageSelect(lang);
  }
  if (namespace) {
    if (teFileTom) teFileTom.setValue(namespace, true);
    else teElements.fileSelect.value = namespace;
  }
  await teLoadCurrentFile();
  if (tePollAppliedKey) await teFinishAppliedRefresh();
  teStartPendingPolling();
}

async function teGoHome() {
  await teCommitPendingSave();
  teReplaceUrl(true, "", true);
  await teApplyRoute();
}

function teGoToNextUntranslated() {
  const visibleRows = teGetVisibleRows();
  const current = Math.floor(teElements.viewport.scrollTop / teTable.rowHeight);
  let next = visibleRows.findIndex((row, index) => index > current && row.status === "Untranslated");
  if (next < 0) next = visibleRows.findIndex((row) => row.status === "Untranslated");
  teTable.scrollToRow(next);
}

function teShowEditorView() {
  if (teElements.editorView) teElements.editorView.hidden = false;
  if (teElements.discussionsView) teElements.discussionsView.hidden = true;
  teElements.viewTabs?.querySelectorAll("[data-view]").forEach((tab) => {
    const active = tab.dataset.view === "editor";
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  // While hidden the viewport reports clientHeight 0, so rows may have been
  // rendered empty. Recompute once the editor is visible again.
  requestAnimationFrame(() => teTable.render());
}

function teShowDiscussionsView() {
  if (teElements.editorView) teElements.editorView.hidden = true;
  if (teElements.discussionsView) teElements.discussionsView.hidden = false;
  teElements.viewTabs?.querySelectorAll("[data-view]").forEach((tab) => {
    const active = tab.dataset.view === "discussions";
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  teEnterDiscussionsView();
}

function teSwitchView(view) {
  if (view === "discussions") {
    const logViewError = (err) => {
      if (typeof logError === "function") logError("[Translation Editor]: discussions view failed", err);
    };
    teRunWhenAuthenticated(teShowDiscussionsView, logViewError).catch(logViewError);
    return;
  }
  teShowEditorView();
}
