// Incremented on every load so a slow older response cannot overwrite a newer selection.
let teLoadSeq = 0;

async function teRenameKeys(entries, renames, transform) {
  if (!entries || !renames || !Object.keys(renames).length) return entries;
  let next = { ...entries };
  for (const [oldKey, newKey] of Object.entries(renames)) {
    if (!Object.prototype.hasOwnProperty.call(next, oldKey) || Object.prototype.hasOwnProperty.call(next, newKey)) continue;
    next = { ...next, [newKey]: await transform(next[oldKey], newKey) };
    delete next[oldKey];
  }
  return next;
}

// Only value-identical renames are recorded by sync-source.js in .source.json.
// Carry the draft over, but recompute both key-dependent hashes for the new key
// so a safe rename is not reported as a source/target change.
async function teRemapDraftRenames(entries, renames, source) {
  return teRenameKeys(entries, renames, async (entry, newKey) => {
    const next = { ...entry };
    if (source && typeof source[newKey] === "string") {
      next.sourceHash = await teHashSource(source[newKey], newKey);
      if (typeof next.target === "string") next.baseTargetHash = await teHashTarget(next.target, newKey);
    }
    return next;
  });
}

function teApplyDraftToRows(rows, draftEntries) {
  if (!draftEntries) return;
  rows.forEach((row) => {
    const entry = draftEntries[row.key];
    if (!entry || typeof entry.target !== "string") return;
    row.target = entry.target;
    row.edited = true;
    row.draftSourceHash = typeof entry.sourceHash === "string" ? entry.sourceHash : row.currentSourceHash;
    row.draftBaseTargetHash = typeof entry.baseTargetHash === "string" ? entry.baseTargetHash : row.currentTargetHash;
    row.originalBaseTargetHash = typeof entry.originalBaseTargetHash === "string" ? entry.originalBaseTargetHash : null;
    row.lineChangeAcknowledged = entry.lineChangeAcknowledged === true;
    row.reconfirmed = entry.reconfirmed === true;
    row.status = teComputeStatus(row);
  });
}

function teLockSubmittedRows(rows, draft) {
  const entries = draft?.entries || {};
  rows.forEach((row) => {
    row.prPending = true;
    row.prUrl = draft?.prUrl || "";
    row.prNumber = draft?.prNumber || null;
    row.prValue = row.target;
    row.draftSubmitted = Object.prototype.hasOwnProperty.call(entries, row.key);
    row.status = "PR Pending";
  });
}

function teResetRowsToOriginal(rows) {
  rows.forEach((row) => {
    row.edited = false;
    row.reconfirmed = false;
    row.target = row.originalTarget;
    row.draftSourceHash = row.currentSourceHash;
    row.draftBaseTargetHash = row.currentTargetHash;
    row.originalBaseTargetHash = null;
    row.lineChangeAcknowledged = false;
    row.prPending = false;
    row.prUrl = "";
    row.prNumber = null;
    row.prValue = "";
    row.prConflicts = [];
    row.draftSubmitted = false;
    row.status = teComputeStatus(row);
  });
}

function teSubmissionGuardForDraft(draft) {
  if (draft?.guard && typeof draft.guard === "object") return draft.guard;
  const entries = draft?.entries || {};
  const expectedTargets = {};
  Object.entries(entries).forEach(([key, entry]) => {
    if (typeof entry?.target === "string") expectedTargets[key] = entry.target;
  });
  return { baseSnapshot: null, baseTargetBlobSha: null, requiresTargetChange: false, expectedTargets };
}

async function teVerifySubmittedContent(lang, namespace, draft) {
  const guard = teSubmissionGuardForDraft(draft);
  const expectedTargets = guard.expectedTargets && typeof guard.expectedTargets === "object" ? guard.expectedTargets : {};
  try {
    const manifest = await teFetchManifest(true, true);
    if (!manifest?.snapshot) return false;
    if (guard.baseSnapshot && manifest.snapshot === guard.baseSnapshot) return false;
    const target = await teFetchSnapshotTarget(manifest, lang, namespace, false);
    if (!target?.text) return false;
    if (guard.requiresTargetChange) {
      if (!target.blobSha) return false;
      if (guard.baseTargetBlobSha && target.blobSha === guard.baseTargetBlobSha) return false;
    }
    const targetFlat = teFlattenTranslations(target.json);
    for (const [key, value] of Object.entries(expectedTargets)) {
      if (targetFlat[key] !== value) return false;
    }
    return true;
  } catch (_err) {
    return false;
  }
}

// A verified processor result is not proof that the published snapshot and
// target file are readable yet. Keep the draft locked until the new content
// actually contains the submitted values.
async function teFinalizeVerifiedSubmission(lang, namespace, file, draft, isStale) {
  const verified = await teVerifySubmittedContent(lang, namespace, draft);
  if (isStale()) return "stale";
  if (!verified) return "pending";
  await teClearDraft(lang, file);
  if (isStale()) return "stale";
  await teInvalidateOpenPrsCache();
  await teInvalidateLocaleSnapshot();
  return "applied";
}

async function teLoadCurrentFile(forcePrRefresh = false, silent = false, pollPrNumber = null, draftTarget = null, pollMode = false, keepRowsOnError = false) {
  if (pollMode) return teLoadCurrentFileInner(forcePrRefresh, silent, pollPrNumber, draftTarget, pollMode, keepRowsOnError);
  // Any visible load already reflects the published state.
  teState.pendingRefreshAfterEdit = false;
  teSetSidebarBusy(true);
  try {
    return await teLoadCurrentFileInner(forcePrRefresh, silent, pollPrNumber, draftTarget, pollMode, keepRowsOnError);
  } finally {
    teSetSidebarBusy(false);
  }
}

async function teLoadCurrentFileInner(forcePrRefresh = false, silent = false, pollPrNumber = null, draftTarget = null, pollMode = false, keepRowsOnError = false) {
  const lang = draftTarget?.lang || teElements.languageSelect.value;
  const namespace = draftTarget?.namespace || teElements.fileSelect.value;
  if (!lang || !namespace) return;
  const file = `${namespace}.json`;
  const seq = pollMode ? null : ++teLoadSeq;
  const isStale = () => seq !== null && seq !== teLoadSeq;
  const markApplied = () => {
    if (pollMode) tePollAppliedKey = teDraftKey(lang, file);
  };

  if (!silent) {
    teElements.emptyState.textContent = i18n.t("translationEditor.loading");
    teElements.emptyState.style.display = "";
  }
  try {
    const isNewLanguage = !!teState.languages.find((entry) => entry.lang === lang)?.pending;
    const loaded = await teLoadGithubRows(lang, namespace, isNewLanguage, forcePrRefresh);
    if (isStale()) return;
    const { rows, source, target, meta, renames, enBlobSha, targetBlobSha } = loaded;
    if (pollMode) tePollTargetFromFallback = loaded.targetFromFallback === true;
    else teState.targetFromFallback = loaded.targetFromFallback === true;

    // A language absent from the locales repo loads with an empty target by
    // design. Freshness would flag every key as missing and unverified, which
    // is not a real conflict for a language that has no file yet.
    let freshness = null;
    if (loaded.targetText !== null) {
      freshness = await teCheckLanguageOpen({
        source,
        target,
        meta: meta?.namespaces?.[namespace],
        ns: namespace,
        enBlobSha,
        targetBlobSha,
        sourceHashes: Object.fromEntries(rows.map((row) => [row.key, row.currentSourceHash])),
      });
    }
    if (isStale()) return;
    if (!pollMode) teState.freshness = freshness;
    if (freshness) teApplyFreshness(rows, freshness);

    let draft = null;
    let draftLoadFailed = false;
    try {
      draft = await teLoadDraft(lang, file);
    } catch (_err) {
      draftLoadFailed = true;
    }
    if (isStale()) return;
    if (!pollMode) {
      teState.draftWarning = "";
      teState.draftWarningKeys = [];
      if (draft?.warning) {
        teState.draftWarning = draft.warning;
        teState.draftWarningKeys = draft.warningKeys || [];
        try {
          await teUpdateDraft(lang, file, { warning: null, warningKeys: [] });
        } catch (_err) {
          /* A stale warning is harmless; it is replaced on the next result. */
        }
      }
    }
    if (draft?.entries) {
      draft = { ...draft, entries: await teRemapDraftRenames(draft.entries, renames, source) };
      // Rebase stale hashes onto the source/target files we just loaded, so a
      // draft edited before an English change is not permanently "source-changed".
      const rebased = { ...draft.entries };
      let hashesUpdated = false;
      for (const row of rows) {
        const entry = rebased[row.key];
        if (!entry || typeof entry.target !== "string") continue;
        // Preserve the hash the contributor actually edited against BEFORE
        // rebasing; the submit preview uses it to detect a concurrent change.
        let next = entry;
        if (typeof entry.originalBaseTargetHash !== "string") {
          next = { ...next, originalBaseTargetHash: entry.baseTargetHash };
          hashesUpdated = true;
        }
        if (next.sourceHash !== row.currentSourceHash || next.baseTargetHash !== row.currentTargetHash) {
          next = { ...next, sourceHash: row.currentSourceHash, baseTargetHash: row.currentTargetHash };
          hashesUpdated = true;
        }
        if (next !== entry) rebased[row.key] = next;
      }
      if (hashesUpdated) {
        draft = { ...draft, entries: rebased };
        try {
          await teUpdateDraft(lang, file, { entries: rebased });
        } catch (_err) {
          // UI state stays correct even if persistence fails.
        }
      }
      const comparison = await teCompareDraft({ draft, source, target });
      if (isStale()) return;
      const changedKeys = Object.entries(comparison.keys)
        .filter(([key, info]) => info.status !== "ok" && !draft.entries?.[key]?.reconfirmed)
        .map(([key]) => key);
      if (changedKeys.length) {
        // The conflict banner renders these as grouped keys; no separate
        // draftWarning string is needed here.
        changedKeys.forEach((key) => {
          const row = rows.find((entry) => entry.key === key);
          if (row) row.status = "Outdated";
        });
      }
    }
    let draftEntries = draft?.entries;
    if (draftEntries) {
      const recovery = teRecoverEmptyDrafts(rows, draftEntries);
      if (recovery.recovered.length) {
        draftEntries = recovery.entries;
        draft = { ...draft, entries: draftEntries };
        try {
          await teUpdateDraft(lang, file, { entries: draftEntries });
        } catch (_err) {
          // The recovered UI state stays valid even if the storage write fails.
        }
        if (isStale()) return;
      }
      teApplyDraftToRows(rows, draftEntries);
    }

    let openPrs = [];
    let prLoadFailed = false;
    let prMerged = false;
    try {
      if (pollPrNumber && !forcePrRefresh) {
        // A poll only checks the contributor's own PR. The full list is
        // refreshed only when that PR actually changed.
        const check = await teCheckPolledPr(pollPrNumber);
        prMerged = check.pr?.merged === true;
        if (check.changed) openPrs = await teLoadOpenPrs(true);
        else {
          const stored = await browser.storage.local.get("translationPrCache");
          openPrs = stored.translationPrCache?.data || [];
          if (check.pr?.state === "closed" && !check.pr.merged && draft?.status === "submitted" && draft.submissionIds?.length) {
            if (isStale()) return;
            if (!pollMode) {
              teState.draftWarning = i18n.t("translationEditor.submitModal.failed", { error: `PR #${pollPrNumber} was closed without being merged` });
              teState.draftWarningKeys = [];
            }
            const warning = i18n.t("translationEditor.submitModal.failed", { error: `PR #${pollPrNumber} was closed without being merged` });
            await teUpdateDraft(lang, file, {
              status: "draft",
              prUrl: "",
              prNumber: null,
              submissionIds: [],
              entries: draft.entries || {},
              guard: null,
              warning,
              warningKeys: [],
            });
            draft = null;
            openPrs = [];
          }
        }
      } else {
        openPrs = await teLoadOpenPrs(forcePrRefresh || draft?.status === "submitted");
      }
      teApplyPrState(rows, lang, namespace, openPrs);
      if (!pollMode) teState.prError = teOpenPrsHadPartialFailure() ? "Some pull requests could not be checked; pending keys may be incomplete." : "";
    } catch (err) {
      prLoadFailed = true;
      teApplyPrState(rows, lang, namespace, []);
      if (!pollMode) teState.prError = err.message;
    }
    if (isStale()) return;

    if (draft?.status === "submitted") {
      teLockSubmittedRows(rows, draft);
    }

    if (draft?.status === "submitted" && draft.submissionIds?.length && (!prLoadFailed || prMerged)) {
      const results = await teLoadSubmissionResults(draft.submissionIds.map((id) => ({ id, prNumber: draft.prNumber })));
      if (isStale()) return;
      if (results.length) {
        const failed = results.filter((entry) => !["applied", "already-applied"].includes(entry.result.status));
        if (!failed.length) {
          const finalized = await teFinalizeVerifiedSubmission(lang, namespace, file, draft, isStale);
          if (finalized === "stale") return;
          if (finalized === "applied") {
            markApplied();
            if (isStale()) return;
            if (!pollMode) {
              return teLoadCurrentFileInner(true, silent, pollPrNumber, draftTarget, pollMode, keepRowsOnError);
            }
          }
        } else {
          const warning = failed.map((entry) => teSubmitStatusText(entry.result.status)).join(" | ");
          const warningKeys = failed.flatMap((entry) => teParseResultKeys(entry.result.detail) || []);
          if (!pollMode) {
            teState.draftWarning = warning;
            teState.draftWarningKeys = warningKeys;
          }
          // A failed submission did not refresh the metadata hash, so the
          // per-key confirmation is no longer valid for this source state.
          if (isStale()) return;
          const entries = (await teLoadDraft(lang, file))?.entries || {};
          for (const entry of Object.values(entries)) {
            delete entry.reconfirmed;
          }
          rows.forEach((row) => {
            row.reconfirmed = false;
          });
          if (isStale()) return;
          await teUpdateDraft(lang, file, { status: "draft", prUrl: "", prNumber: null, submissionIds: [], entries, guard: null, warning, warningKeys });
          if (isStale()) return;
        }
      } else if (prMerged) {
        const finalized = await teFinalizeVerifiedSubmission(lang, namespace, file, draft, isStale);
        if (finalized === "stale") return;
        if (finalized === "applied") {
          markApplied();
          if (isStale()) return;
          if (!pollMode) {
            return teLoadCurrentFileInner(true, silent, pollPrNumber, draftTarget, pollMode, keepRowsOnError);
          }
        }
      } else if (draft.prNumber) {
        // A submission merged before result comments existed (or while the
        // comment was not delivered) has no feedback to read. A merged PR is
        // proof the submission was consumed, so clear the stale draft.
        try {
          const token = await githubContributeService.getToken();
          const pr = await githubContributeService.request(`/repos/${TE_REPO.owner}/${TE_REPO.name}/pulls/${draft.prNumber}`, { cache: "no-store" }, token);
          if (pr?.merged) {
            const finalized = await teFinalizeVerifiedSubmission(lang, namespace, file, draft, isStale);
            if (finalized === "stale") return;
            if (finalized === "applied") {
              markApplied();
              if (isStale()) return;
              if (!pollMode) {
                return teLoadCurrentFileInner(true, silent, pollPrNumber, draftTarget, pollMode, keepRowsOnError);
              }
            }
          } else if (pr?.state === "closed") {
            if (isStale()) return;
            const warning = i18n.t("translationEditor.submitModal.failed", { error: `PR #${draft.prNumber} was closed without being merged` });
            if (!pollMode) {
              teState.draftWarning = warning;
              teState.draftWarningKeys = [];
            }
            const entries = (await teLoadDraft(lang, file))?.entries || {};
            await teUpdateDraft(lang, file, { status: "draft", prUrl: "", prNumber: null, submissionIds: [], entries, guard: null, warning, warningKeys: [] });
            if (isStale()) return;
            teApplyPrState(rows, lang, namespace, []);
          }
        } catch (_err) {
          // Keep the draft when PR state cannot be verified.
        }
      }
    }

    // One synchronous state transition: the old table never gets paired with
    // the new file key, so a keystroke cannot write into the wrong draft.
    if (!pollMode) {
      teState.currentLang = lang;
      teState.currentFile = file;
      teState.rows = rows;
      teState.conflictBannerDismissed = false;
      await teSaveLastLang(lang);
      if (isStale()) return;
      teState.editingKey = "";
      teTable.updatePinned();
      teState.dataVersion++;
      teElements.documentTitle.textContent = `${teState.languages.find((entry) => entry.lang === lang)?.label || lang} / ${namespace}.json`;
      teElements.viewport.scrollTop = 0;
      teSetSaveStatus(draftLoadFailed ? "Save failed" : "Saved");
      await teRefreshSubmitCount();
      if (isStale()) return;
      teRender();
    }
  } catch (err) {
    if (isStale() || pollMode) return;
    if (keepRowsOnError && teState.rows.length) {
      teState.prError = err.message;
      teState.dataVersion++;
      teElements.emptyState.style.display = "none";
      teRender();
      return;
    }
    teState.currentLang = "";
    teState.currentFile = "";
    teState.rows = [];
    teState.editingKey = "";
    teTable.updatePinned();
    teState.prError = "";
    teState.draftWarning = "";
    teState.draftWarningKeys = [];
    teState.freshness = null;
    teState.conflictBannerDismissed = false;
    teState.dataVersion++;
    teSetSaveStatus("Save failed");
    teRender();
    teElements.emptyState.textContent = i18n.t("translationEditor.loadError", { error: err.message });
    teElements.emptyState.style.display = "";
  }
}

function teDownloadText(text, filename) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function teFetchTargetFileForTransfer(lang, namespace) {
  try {
    return await teFetchGithubFile(lang, namespace);
  } catch (err) {
    // A language that has not been submitted yet has no target file on main.
    // Treat it as empty; the PR creates the file when the submission lands.
    if (err?.status === 404) return { text: "", json: {} };
    throw err;
  }
}

async function teGetRenamesFor(namespace) {
  try {
    const manifest = await teFetchManifest();
    const sourceMeta = await teFetchSourceMetaAtSnapshot(manifest);
    return teNamespaceRenames(sourceMeta, namespace) || {};
  } catch (_err) {
    return {};
  }
}

async function teRemapPlainValues(entries, renames) {
  return teRenameKeys(entries, renames, (value) => value);
}

async function teDownloadSourceFile() {
  const namespace = teElements.fileSelect.value;
  if (!namespace) return;
  const sourceRaw = await teFetchMainSource(namespace);
  teDownloadText(sourceRaw.text, `en.${namespace}.json`);
}

async function teExportLocaleFile() {
  await teCommitPendingSave();
  const lang = teState.currentLang || teElements.languageSelect.value;
  const namespace = teElements.fileSelect.value;
  if (!lang || !namespace) return;
  const [sourceRaw, targetFile] = await Promise.all([teFetchMainSource(namespace), teFetchTargetFileForTransfer(lang, namespace)]);
  const drafts = await teLoadAllDrafts();
  const draftEntries = drafts[`${lang}/${namespace}.json`]?.entries || {};
  const draftValues = Object.fromEntries(
    Object.entries(draftEntries)
      .filter(([, entry]) => typeof entry?.target === "string")
      .map(([key, entry]) => [key, entry.target]),
  );
  // Repo state plus local work: exporting a file should carry the translations
  // the contributor currently sees, not a stale copy from the repository.
  const text = teSerializeLocaleExport(teFlattenTranslations(sourceRaw.json), {
    ...teFlattenTranslations(targetFile.json),
    ...draftValues,
  });
  teDownloadText(text, `${lang}.${namespace}.json`);
}

async function teImportLocaleFile(file) {
  const lang = teState.currentLang || teElements.languageSelect.value;
  const namespace = teElements.fileSelect.value;
  if (!lang || !namespace) return;
  const text = await file.text();
  const parsed = teParseLocaleImport(text);
  if (!parsed.ok) {
    await showAlert(i18n.t("translationEditor.importModal.invalidFile", { error: parsed.errors.join(", ") }));
    return;
  }
  const [sourceRaw, targetFile, renames] = await Promise.all([teFetchMainSource(namespace), teFetchTargetFileForTransfer(lang, namespace), teGetRenamesFor(namespace)]);
  const entries = Object.fromEntries(Object.entries(parsed.entries).map(([key, value]) => [key, { target: value }]));
  const result = await teBuildDraftEntriesFromImport({
    entries: await teRemapPlainValues(entries, renames),
    source: teFlattenTranslations(sourceRaw.json),
    target: teFlattenTranslations(targetFile.json),
  });
  const rejected = [...parsed.rejected, ...result.rejected];
  const acceptedCount = Object.keys(result.accepted).length;
  if (!acceptedCount) {
    await showAlert(i18n.t("translationEditor.importModal.nothingToImport"));
    return;
  }
  teShowImportModal({ acceptedByLang: { [lang]: { [namespace]: result.accepted } }, rejected, errors: [], acceptedCount });
}
