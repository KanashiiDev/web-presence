function teStatusLabel(status) {
  return i18n.t(`translationEditor.status.${TE_STATUS_BY_LABEL[status] || TE_STATUS.UNTRANSLATED}`);
}

function teSaveStatusLabel(status) {
  if (status === "Saving") return i18n.t("translationEditor.saving");
  if (status === "Save failed") return i18n.t("translationEditor.saveFailed");
  return i18n.t("translationEditor.saved");
}

function teQaTooltipElement() {
  if (teQaTooltipState.element) return teQaTooltipState.element;
  const element = document.createElement("div");
  element.className = "qa-tooltip";
  element.id = "qaTooltip";
  element.setAttribute("role", "tooltip");
  element.hidden = true;
  element.addEventListener("mouseenter", teCancelQaTooltipClose);
  element.addEventListener("mouseleave", teScheduleQaTooltipClose);
  document.body.appendChild(element);
  window.addEventListener("scroll", teHideQaTooltip, true);
  window.addEventListener("resize", teHideQaTooltip);
  teQaTooltipState.element = element;
  return element;
}

function teCancelQaTooltipClose() {
  if (teQaTooltipState.closeTimer) {
    clearTimeout(teQaTooltipState.closeTimer);
    teQaTooltipState.closeTimer = null;
  }
}

function teHideQaTooltip() {
  if (teQaTooltipState.openTimer) {
    clearTimeout(teQaTooltipState.openTimer);
    teQaTooltipState.openTimer = null;
  }
  teCancelQaTooltipClose();
  if (teQaTooltipState.element) teQaTooltipState.element.hidden = true;
  teQaTooltipState.badge = null;
}

function teScheduleQaTooltipClose() {
  teCancelQaTooltipClose();
  teQaTooltipState.closeTimer = setTimeout(teHideQaTooltip, 160);
}

function tePositionQaTooltip(badge, element) {
  const rect = badge.getBoundingClientRect();
  const gap = 8;
  const left = Math.max(gap, Math.min(rect.left, window.innerWidth - element.offsetWidth - gap));
  let top = rect.bottom + gap;
  if (top + element.offsetHeight > window.innerHeight - gap) top = Math.max(gap, rect.top - element.offsetHeight - gap);
  element.style.left = `${Math.round(left)}px`;
  element.style.top = `${Math.round(top)}px`;
}

function teShowQaTooltip(badge, issues) {
  if (!Array.isArray(issues) || !issues.length) return;
  if (teQaTooltipState.openTimer) {
    clearTimeout(teQaTooltipState.openTimer);
    teQaTooltipState.openTimer = null;
  }
  teCancelQaTooltipClose();
  const element = teQaTooltipElement();
  element.replaceChildren();
  issues.forEach((issue) => {
    const item = document.createElement("div");
    item.className = "qa-tooltip-item";
    const icon = document.createElement("span");
    const isError = issue.severity === "error";
    icon.className = `qa-tooltip-icon ${isError ? "qa-error" : "qa-warning"}`;
    icon.appendChild(createSVG(isError ? svg_paths.crossIconPaths : svg_paths.exclamationIconPaths));
    const name = document.createElement("span");
    const nameKey = TE_QA_NAME_KEYS[issue.rule];
    name.textContent = nameKey ? i18n.t(nameKey) : issue.message;
    item.append(icon, name);
    element.appendChild(item);
  });
  element.hidden = false;
  tePositionQaTooltip(badge, element);
  teQaTooltipState.badge = badge;
}

function teScheduleQaTooltipOpen(badge, issues) {
  teCancelQaTooltipClose();
  if (teQaTooltipState.badge === badge && teQaTooltipState.element && !teQaTooltipState.element.hidden) return;
  if (teQaTooltipState.openTimer) clearTimeout(teQaTooltipState.openTimer);
  teQaTooltipState.openTimer = setTimeout(() => {
    teQaTooltipState.openTimer = null;
    teShowQaTooltip(badge, issues);
  }, 120);
}

function teUpdateQaBadge(row, qaColumn) {
  const existing = qaColumn.querySelector(".qa-badge");
  if (existing === teQaTooltipState.badge) teHideQaTooltip();
  existing?.remove();
  const issues = teCollectQaIssues(row.source, row.target, row.key);
  row.qaIssues = issues;
  if (!issues.length) return;

  const hasError = issues.some((issue) => issue.severity === "error");
  const badge = document.createElement("span");
  badge.className = `qa-badge ${hasError ? "qa-error" : "qa-warning"}`;
  badge.textContent = i18n.t("translationEditor.qa.badge");
  badge.tabIndex = 0;
  badge.setAttribute("aria-describedby", "qaTooltip");
  badge.addEventListener("mouseenter", () => teScheduleQaTooltipOpen(badge, issues));
  badge.addEventListener("mouseleave", teScheduleQaTooltipClose);
  badge.addEventListener("focus", () => teShowQaTooltip(badge, issues));
  badge.addEventListener("blur", teScheduleQaTooltipClose);
  badge.addEventListener("keydown", (event) => {
    if (event.key === "Escape") teHideQaTooltip();
  });
  qaColumn.appendChild(badge);
}

function teCreateRow(row) {
  const element = document.createElement("div");
  element.className = "table-row";
  element.dataset.status = row.status;
  element.classList.toggle("is-edited", !!row.edited);

  const sourceColumn = document.createElement("div");
  sourceColumn.className = "col-source";

  const source = document.createElement("div");
  source.className = "source-text te-copyable";
  source.textContent = row.source;
  source.title = row.source;
  sourceColumn.appendChild(source);

  const copyFeedback = document.createElement("span");
  copyFeedback.className = "te-copy-feedback";
  copyFeedback.hidden = true;
  sourceColumn.appendChild(copyFeedback);
  let copyFeedbackTimer = null;

  const showCopyFeedback = (ok) => {
    copyFeedback.textContent = i18n.t(ok ? "translationEditor.copySource.success" : "translationEditor.copySource.failed");
    copyFeedback.classList.toggle("is-error", !ok);
    copyFeedback.hidden = false;
    source.classList.toggle("te-copied", ok);
    clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(() => {
      copyFeedback.hidden = true;
      source.classList.remove("te-copied");
    }, 1400);
  };

  source.addEventListener("click", async () => {
    // A drag selection must stay selectable instead of being copied away.
    if (window.getSelection()?.toString()) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(row.source);
      } else {
        const helper = document.createElement("textarea");
        helper.value = row.source;
        helper.style.position = "fixed";
        helper.style.opacity = "0";
        document.body.appendChild(helper);
        helper.select();
        const copied = document.execCommand("copy");
        helper.remove();
        if (!copied) throw new Error("copy rejected");
      }
      showCopyFeedback(true);
    } catch (err) {
      if (typeof logError === "function") logError("[Translation Editor]: copy source failed", err);
      showCopyFeedback(false);
    }
  });

  const keyRow = document.createElement("div");
  keyRow.className = "te-key-row";
  const key = document.createElement("div");
  key.className = "col-key";
  key.textContent = row.key;
  key.title = row.key;
  keyRow.appendChild(key);
  sourceColumn.appendChild(keyRow);
  element.appendChild(sourceColumn);

  const qaColumn = document.createElement("div");
  qaColumn.className = "qa-column";
  teUpdateQaBadge(row, qaColumn);
  element.appendChild(qaColumn);

  function teRefreshRowStatus() {
    element.dataset.status = row.status;
    element.classList.toggle("is-edited", !!row.edited);
    const pill = element.querySelector(".status-pill");
    pill.className = `status-pill status-${row.status.toLowerCase().replace(/\s+/g, "-")}`;
    pill.textContent = teStatusLabel(row.status);
  }

  // Every edit path must refresh the same row-derived UI in the same order.
  function teRefreshRowUi() {
    teRefreshRowStatus();
    teUpdateQaBadge(row, qaColumn);
    teRefreshRestore();
    teUpdateProgress();
    teUpdateFilterCounts();
    teUpdateConflictBanner();
    teUpdateCancelBtnVisibility();
  }

  const targetCell = document.createElement("div");
  targetCell.className = "col-target";

  const target = document.createElement("input");
  target.className = "target-input";
  target.type = "text";
  target.value = row.prPending ? row.prValue : row.target;
  target.title = target.value;
  target.readOnly = !!row.prPending;
  target.addEventListener("focus", () => {
    if (!row.prPending) {
      teState.editingKey = row.key;
      teTable.updatePinned();
    }
  });
  target.addEventListener("input", () => {
    if (row.prPending) return;
    row.target = target.value;
    if (!row.edited) {
      row.draftSourceHash = row.currentSourceHash;
      row.draftBaseTargetHash = row.currentTargetHash;
    }
    row.edited = row.target !== row.originalTarget;
    if (row.edited) {
      row.reconfirmed = false;
      // A fresh edit is an explicit acknowledgement of the current base.
      row.lineChangeAcknowledged = true;
      row.originalBaseTargetHash = row.draftBaseTargetHash;
    }
    row.status = teComputeStatus(row);
    target.title = row.target;
    teRefreshRowUi();
    element.style.display = teRowMatchesFilter(row, teState.filter, teState.query) ? "" : "none";
    teScheduleSave();
  });
  target.addEventListener("blur", (event) => {
    if (teState.editingKey === row.key) {
      teState.editingKey = "";
      teTable.updatePinned();
      if (teState.pendingRefreshAfterEdit) {
        teState.pendingRefreshAfterEdit = false;
        teLoadCurrentFile(true);
      }
    }
    if (event.relatedTarget && element.contains(event.relatedTarget)) return;
    requestAnimationFrame(() => {
      if (document.activeElement?.classList?.contains("target-input")) return;
      teRender();
    });
  });
  targetCell.appendChild(target);

  const restoreBtn = document.createElement("button");
  restoreBtn.type = "button";
  restoreBtn.className = "te-restore-btn";
  restoreBtn.textContent = i18n.t("translationEditor.restore");
  restoreBtn.addEventListener("click", () => {
    if (row.prPending) return;
    teRestoreRowTarget(row);
    target.value = row.target;
    target.title = row.target;
    teRefreshRowUi();
    teRender();
    teScheduleSave();
    teCommitPendingSave();
  });
  targetCell.appendChild(restoreBtn);

  // Explicit "still correct" acknowledgement for a changed English source.
  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "te-restore-btn";
  confirmBtn.textContent = i18n.t("translationEditor.stillCorrect");
  confirmBtn.addEventListener("click", async () => {
    if (row.prPending) return;
    row.reconfirmed = true;
    row.lineChangeAcknowledged = true;
    row.originalBaseTargetHash = row.draftBaseTargetHash;
    row.status = teComputeStatus(row);
    teRefreshRowUi();
    teRender();
    try {
      // Capture the target once: re-reading teState after the storage await
      // could write this entry into a different language's draft.
      const lang = teState.currentLang;
      const file = teState.currentFile;
      const current = (await teLoadDraft(lang, file))?.entries || {};
      await teSaveDraft(lang, file, {
        ...current,
        [row.key]: {
          target: row.target,
          sourceHash: row.currentSourceHash,
          baseTargetHash: row.currentTargetHash,
          reconfirmed: true,
        },
      });
      await teCommitPendingSave();
      await teRefreshSubmitCount();
    } catch (_err) {
      // The in-memory state is already updated; persistence is best effort.
    }
  });
  targetCell.appendChild(confirmBtn);

  function teRefreshRestore() {
    const needsConfirm = !row.prPending && !row.edited && !row.reconfirmed && (row.keyStatus === "outdated" || row.keyStatus === "unverified");
    restoreBtn.hidden = !!row.prPending || !teShouldShowRestore(row);
    confirmBtn.hidden = !needsConfirm;
  }
  teRefreshRestore();
  element.appendChild(targetCell);

  const status = document.createElement("div");
  status.className = "col-status";
  const pill = document.createElement("span");
  pill.className = `status-pill status-${row.status.toLowerCase().replace(/\s+/g, "-")}`;
  pill.textContent = teStatusLabel(row.status);
  if (row.prPending) {
    const conflicts = row.prConflicts.map((pr) => `#${pr.number}`).join(", ");
    pill.title = i18n.t("translationEditor.prTitle", { number: row.prNumber, url: row.prUrl });
    if (conflicts) pill.title += ` | ${i18n.t("translationEditor.prConflict", { list: conflicts })}`;
  }
  let statusContent = pill;
  if (row.prPending && row.prUrl) {
    const link = document.createElement("a");
    link.className = "te-pr-link";
    link.href = row.prUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = pill.title;
    link.appendChild(pill);
    statusContent = link;
  }
  status.appendChild(statusContent);
  status.appendChild(teCreateDiscussionButton(row));
  element.appendChild(status);

  return element;
}

function teRowHasQaIssues(row) {
  if (!Array.isArray(row.qaIssues)) row.qaIssues = teCollectQaIssues(row.source, row.target, row.key);
  return row.qaIssues.length > 0;
}
