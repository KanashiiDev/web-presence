function teShowFileModal(entry) {
  const body = document.createElement("div");
  body.className = "te-home-files";
  const namespaces = entry.namespaces?.length ? entry.namespaces : ["extension"];
  namespaces.forEach((namespace) => {
    const stats = entry.files?.[namespace] || {};
    const card = teCreateOverviewCard({
      name: `${namespace}.json`,
      code: namespace,
      progress: stats.progress,
      words: stats.wordsRemaining,
      publishedProgress: stats.publishedProgress,
      onSelect: async () => {
        modal.remove();
        await teOpenLanguage(entry.lang, namespace);
      },
    });
    card.dataset.file = namespace;
    body.appendChild(card);
  });
  const modal = createContentModal(i18n.t("translationEditor.home.fileModal.title", { lang: entry.label || entry.lang }), body, "te-home-modal");
}

async function teActivateStatusScroll(root) {
  const sections = Array.from(root?.querySelectorAll?.(".contribute-status") || []);
  if (sections.length) await activateSimpleBar(sections);
}

function teListSection(items, title, variant = "") {
  const section = document.createElement("div");
  if (variant) section.className = `contribute-status ${variant}`;
  const heading = document.createElement("div");
  heading.textContent = title;
  section.appendChild(heading);
  const list = document.createElement("ul");
  items.slice(0, 30).forEach((text) => {
    const item = document.createElement("li");
    item.textContent = text;
    list.appendChild(item);
  });
  section.appendChild(list);
  return section;
}

function teIssueSection(issues, title, variant) {
  const section = document.createElement("div");
  section.className = `contribute-status ${variant}`;
  const heading = document.createElement("div");
  heading.textContent = title;
  section.appendChild(heading);

  const groups = new Map();
  issues.forEach((issue) => {
    const groupKey = issue.key || "";
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(issue);
  });

  groups.forEach((groupIssues, groupKey) => {
    const group = document.createElement("div");
    group.className = "te-qa-group";
    if (groupKey) {
      const label = document.createElement("div");
      label.className = "te-qa-group-key";
      label.textContent = groupKey;
      group.appendChild(label);
    }
    groupIssues.slice(0, 20).forEach((issue) => {
      teQaIssueLabel(issue, true).forEach((text) => {
        const line = document.createElement("div");
        line.className = "te-qa-line";
        line.textContent = text;
        group.appendChild(line);
      });
    });
    section.appendChild(group);
  });
  return section;
}

function teSubmitFileRow(file) {
  const row = document.createElement("div");
  row.className = "te-submit-file";

  const line = document.createElement("div");
  line.className = "te-submit-file-row";

  const path = document.createElement("span");
  path.className = "te-submit-path";
  path.textContent = file.namespace ? file.path : i18n.t("translationEditor.submitModal.metadata");
  line.appendChild(path);

  const count = document.createElement("span");
  count.className = "badge badge-sm";
  count.textContent = file.namespace ? String(file.keys.length) : file.keys.join(", ");
  line.appendChild(count);

  const toggle = document.createElement("button");
  toggle.className = "btn btn-sm te-submit-toggle";
  toggle.textContent = i18n.t("translationEditor.submitModal.showKeys");
  line.appendChild(toggle);
  row.appendChild(line);

  const keys = document.createElement("div");
  keys.className = "te-submit-keys";
  keys.hidden = true;
  if (file.keys.length) {
    file.keys.forEach((key) => {
      const chip = document.createElement("span");
      chip.className = "te-submit-key";
      chip.textContent = key;
      chip.title = key;
      keys.appendChild(chip);
    });
  } else {
    const empty = document.createElement("span");
    empty.className = "te-submit-key";
    empty.textContent = i18n.t("translationEditor.submitModal.noKeys");
    keys.appendChild(empty);
  }
  toggle.addEventListener("click", () => {
    keys.hidden = !keys.hidden;
    toggle.textContent = i18n.t(keys.hidden ? "translationEditor.submitModal.showKeys" : "translationEditor.submitModal.hideKeys");
    if (!keys.hidden) void activateSimpleBar(keys);
  });

  row.appendChild(keys);
  return row;
}

async function teResolveFinishedSubmission(lang, file, draft, pr) {
  const namespace = file.replace(/\.json$/, "");
  if (draft.submissionIds?.length) {
    try {
      const results = await teLoadSubmissionResults(draft.submissionIds.map((id) => ({ id, prNumber: draft.prNumber })));
      if (results.length) {
        if (results.every((entry) => ["applied", "already-applied"].includes(entry.result.status))) {
          return teFinalizeVerifiedSubmission(lang, namespace, file, draft, () => false);
        }
        const warning = results
          .filter((entry) => !["applied", "already-applied"].includes(entry.result.status))
          .map((entry) => teSubmitStatusText(entry.result.status))
          .join(" | ");
        const warningKeys = results.flatMap((entry) => teParseResultKeys(entry.result.detail) || []);
        const entries = (await teLoadDraft(lang, file))?.entries || draft.entries || {};
        await teUpdateDraft(lang, file, { status: "draft", prUrl: "", prNumber: null, submissionIds: [], entries, guard: null, warning, warningKeys });
        return "failed";
      }
    } catch (_err) {
      // Result comments are optional once the PR itself is resolved.
    }
  }
  if (pr?.merged) {
    return teFinalizeVerifiedSubmission(lang, namespace, file, draft, () => false);
  }
  const warning = i18n.t("translationEditor.submitModal.failed", { error: `PR #${draft.prNumber} was closed without being merged` });
  // Keep the contributor's text, but release the submitted lock.
  const entries = (await teLoadDraft(lang, file))?.entries || draft.entries || {};
  await teUpdateDraft(lang, file, { status: "draft", prUrl: "", prNumber: null, submissionIds: [], entries, guard: null, warning, warningKeys: [] });
  return "failed";
}

function teShowSubmitModal({ lang, files, blocked = [], errors, warnings, issues = [] }) {
  const body = document.createElement("div");
  const keyCount = files.reduce((count, file) => count + file.keys.length, 0);

  const header = document.createElement("div");
  header.className = "te-submit-header";
  const summary = document.createElement("span");
  summary.className = "te-submit-count";
  summary.textContent = i18n.t("translationEditor.submitModal.summary", { lang, files: files.length, keys: keyCount });
  header.appendChild(summary);
  body.appendChild(header);

  if (blocked.length) {
    body.appendChild(
      teListSection(
        blocked.map((entry) => `${entry.namespace}:${entry.key} — ${entry.reason}`),
        i18n.t("translationEditor.submitModal.partialSummary", { passing: keyCount, blocked: blocked.length }),
        "warning",
      ),
    );
  }

  const fileList = document.createElement("div");
  fileList.className = "te-submit-files";
  files.forEach((file) => fileList.appendChild(teSubmitFileRow(file)));
  body.appendChild(fileList);

  const errorIssues = issues.filter((issue) => issue.severity === "error");
  const warningIssues = issues.filter((issue) => issue.severity === "warning");
  // Count what is actually rendered: `warnings` also holds informational
  // entries never shown as issues, so its length can be far larger.
  const warningCount = warningIssues.length || warnings.length;
  const errorCount = errorIssues.length || errors.length;
  if (warningIssues.length) {
    body.appendChild(teIssueSection(warningIssues, i18n.t("translationEditor.submitModal.warnings", { count: warningCount }), "warning"));
  } else if (warnings.length) {
    body.appendChild(teListSection(warnings, i18n.t("translationEditor.submitModal.warnings", { count: warningCount }), "warning"));
  }
  if (errorIssues.length) {
    body.appendChild(teIssueSection(errorIssues, i18n.t("translationEditor.submitModal.errors", { count: errorCount }), "error"));
  } else if (errors.length) {
    body.appendChild(teListSection(errors, i18n.t("translationEditor.submitModal.errors", { count: errorCount }), "error"));
  }

  const status = document.createElement("div");
  status.className = "submit-status";
  body.appendChild(status);

  const confirm = document.createElement("button");
  confirm.className = "btn btn-primary";
  confirm.textContent = blocked.length ? i18n.t("translationEditor.submitModal.confirmPassing") : i18n.t("translationEditor.submitModal.confirm");
  confirm.disabled = errors.length > 0 || !files.length;
  confirm.addEventListener("click", async () => {
    confirm.disabled = true;
    const token = await githubContributeService.getToken();
    if (!token) {
      status.textContent = i18n.t("translationEditor.submitModal.connectHeader");
      confirm.disabled = false;
      return;
    }
    // Every translation PR uses the same fork branch. A second submission
    // would be merged into the still-open PR and make the first one look lost.
    const drafts = await teLoadAllDrafts();
    const openSubmissions = [];
    for (const [key, draft] of Object.entries(drafts || {})) {
      if (draft?.status !== "submitted" || !draft?.prNumber) continue;
      let pr;
      try {
        pr = await githubContributeService.request(`/repos/${TE_REPO.owner}/${TE_REPO.name}/pulls/${draft.prNumber}`, { cache: "no-store" }, token);
      } catch (err) {
        status.textContent = i18n.t("translationEditor.submitModal.failed", { error: `PR #${draft.prNumber}: ${err.message}` });
        confirm.disabled = false;
        return;
      }
      if (pr?.state === "closed") {
        const parsed = teParseDraftKey(key);
        if (parsed) {
          let resolved = "failed";
          try {
            resolved = await teResolveFinishedSubmission(parsed.lang, parsed.file, draft, pr);
          } catch (_err) {
            // A storage failure must not re-lock a PR the repository resolved.
          }
          if (resolved === "pending") {
            status.textContent = i18n.t("translationEditor.submitModal.waitingForResult");
            confirm.disabled = false;
            return;
          }
          continue;
        }
      }
      openSubmissions.push(draft);
    }
    if (openSubmissions.length) {
      const openSubmission = openSubmissions[0];
      await showAlert(i18n.t("translationEditor.submitModal.openPrExists", { number: openSubmission.prNumber }), openSubmission.prUrl || "", "warn");
      confirm.disabled = false;
      return;
    }
    // A branch can carry submissions for several languages; keep the PR
    // metadata language-neutral so it never misrepresents the PR contents.
    const languages = [...new Set(files.map((file) => file.lang).filter(Boolean))];
    const prTitle = "locale(submissions)";
    const prBody = [
      "## Translation submissions",
      "",
      `Languages: ${languages.join(", ")}`,
      `Files: ${files.map((file) => `\`${file.path}\``).join(", ")}`,
      `Keys: ${keyCount}`,
      "",
      `*Submitted via Web Presence v${browser.runtime.getManifest().version}*`,
    ].join("\n");
    // An outside click must not abort PR creation.
    modal.dataset.locked = "1";
    try {
      const result = await teSubmitSubmissions({
        submissions: files,
        title: prTitle,
        body: prBody,
        token,
        onStatus: (value) => {
          const key = `translationEditor.stage.${value}`;
          status.textContent = i18n.t(key) === key ? value : i18n.t(key);
        },
      });
      delete modal.dataset.locked;
      for (const file of files) {
        await teUpdateDraft(lang, `${file.namespace}.json`, {
          status: "submitted",
          prUrl: result.prUrl,
          prNumber: result.prNumber,
          submissionIds: [file.id],
          guard: file.guard && typeof file.guard === "object" ? file.guard : null,
        });
      }
      await teInvalidateOpenPrsCache();
      teElements.submitBtn.disabled = false;
      modal.remove();
      const displayLang = teNormalizeLang(teState.currentLang || lang);
      const displayFile = teState.currentFile;
      const displayKey = displayLang && displayFile ? teDraftKey(displayLang, displayFile) : "";
      if (displayKey && files.some((file) => teDraftKey(lang, `${file.namespace}.json`) === displayKey) && teState.rows.length) {
        const displayedDraft = await teLoadDraft(displayLang, displayFile).catch(() => null);
        const lockDraft = displayedDraft || { prUrl: result.prUrl, prNumber: result.prNumber, entries: teBuildDraftEntriesFromRows(teState.rows) };
        teLockSubmittedRows(teState.rows, lockDraft);
        teState.editingKey = "";
        teTable.updatePinned();
        teState.dataVersion++;
        teRender();
      }
      await teLoadCurrentFile(true, false, null, null, false, true);
      teStartPendingPolling();
      const statusLabel = i18n.t(result.updated ? "translationEditor.submitModal.updated" : "translationEditor.submitModal.created");
      await showAlert(
        i18n.t("translationEditor.submitModal.success", { status: statusLabel, url: result.prUrl }),
        i18n.t("translationEditor.submitModal.processing", { url: result.prUrl }),
      );
    } catch (err) {
      status.textContent = i18n.t("translationEditor.submitModal.failed", { error: err.message });
      delete modal.dataset.locked;
      confirm.disabled = false;
      teElements.submitBtn.disabled = false;
    }
  });

  const modal = createContentModal(i18n.t("translationEditor.submitModal.title"), body, "", [confirm]);
  void teActivateStatusScroll(body);
}

function teBuildSubmissionGuard({ manifest, target, submission, targetFlat, isNewTarget }) {
  const changes = submission?.payload?.changes || {};
  const expectedTargets = {};
  let requiresTargetChange = false;
  Object.entries(changes).forEach(([key, change]) => {
    expectedTargets[key] = change.value;
    if (isNewTarget || targetFlat[key] !== change.value) requiresTargetChange = true;
  });
  return {
    baseSnapshot: typeof manifest?.snapshot === "string" ? manifest.snapshot : null,
    baseTargetBlobSha: typeof target?.blobSha === "string" ? target.blobSha : null,
    requiresTargetChange,
    expectedTargets,
  };
}

async function teBuildPreviewChanges({ draftEntries, sourceFlat, targetFlat, pendingKeys, lang, namespace, warnings, skipMissing = false, isNewTarget = false }) {
  const filtered = Object.entries(draftEntries || {}).filter(([key, entry]) => {
    if (typeof entry.target !== "string" || !Object.prototype.hasOwnProperty.call(sourceFlat, key)) return false;
    if (skipMissing || entry.target !== targetFlat[key]) return true;
    // Only an explicit per-key acknowledgement re-sends an unchanged value.
    return entry.reconfirmed === true;
  });
  // Rebase hashes against the files actually loaded for this preview. A draft
  // captured against an older English source must not block submission: the
  // editor recomputes them on every submit, and per-key QA still rejects real
  // breakage (for example a missing placeholder).
  // Validate against the target we are ABOUT to write, not the stale file we
  // loaded. Otherwise every submitted key looks "missing" for a new language
  // whose target file does not exist yet.
  const effectiveTarget = { ...targetFlat };
  for (const [key, entry] of filtered) effectiveTarget[key] = entry.target;
  const changes = await Promise.all(
    filtered.map(async ([key, entry]) => {
      const currentSourceHash = await teHashSource(sourceFlat[key], key);
      // A new language has no target file yet, and the submission processor
      // seeds its target from the English source. Hash that same value so the
      // three-way patch sees the real base instead of an empty string.
      const baseTargetValue = isNewTarget ? sourceFlat[key] : (targetFlat[key] ?? "");
      const baseTargetHash = await teHashTarget(baseTargetValue, key);
      const reconfirm = entry.reconfirmed === true;
      return {
        key,
        source: sourceFlat[key],
        target: entry.target,
        sourceHash: currentSourceHash,
        baseTargetHash,
        currentSourceHash,
        reconfirm,
        originalBaseTargetHash: typeof entry.originalBaseTargetHash === "string" ? entry.originalBaseTargetHash : null,
        lineChangeAcknowledged: entry.lineChangeAcknowledged === true,
      };
    }),
  );

  // Informational only: the contributor may still submit deliberately.
  // The processor remains authoritative and will report a real conflict.
  for (const change of changes) {
    if (change.originalBaseTargetHash && change.originalBaseTargetHash !== change.baseTargetHash && !change.lineChangeAcknowledged) {
      warnings.push(i18n.t("translationEditor.submitModal.lineChanged", { key: change.key }));
    }
  }

  const pendingConflictKeys = new Set();
  changes.forEach(({ key }) => {
    if (pendingKeys?.get(`${lang}/${namespace}`)?.has(key)) {
      pendingConflictKeys.add(key);
      warnings.push(i18n.t("translationEditor.submitModal.pendingConflict", { key }));
    }
    // Reconfirmed keys are intentionally not warned about here: the user has
    // already reviewed the new English source and confirmed the value.
  });
  const validation = teValidateChanges(sourceFlat, effectiveTarget, changes, {
    skipMissing,
    keyScope: changes.map((change) => change.key),
  });
  const errorCodes = new Map();
  for (const issue of validation.issues || []) {
    if (issue.severity !== "error") continue;
    const codes = errorCodes.get(issue.key) || [];
    if (!codes.includes(issue.rule)) codes.push(issue.rule);
    errorCodes.set(issue.key, codes);
  }
  const blocked = [];
  const passing = changes.filter((change) => {
    if (pendingConflictKeys.has(change.key)) {
      blocked.push({ key: change.key, reason: i18n.t("translationEditor.submitModal.pendingConflict", { key: change.key }) });
      return false;
    }
    const codes = errorCodes.get(change.key) || [];
    if (codes.length) {
      blocked.push({ key: change.key, reason: codes.join(", ") });
      return false;
    }
    return true;
  });
  return { changes: passing, blocked, validation };
}

async function teOpenSubmitPreview() {
  if (teState.submitPreviewBusy) return;
  teState.submitPreviewBusy = true;
  teElements.submitBtn.disabled = true;
  const submitLabel = teElements.submitBtn.textContent;
  teElements.submitBtn.textContent = i18n.t("translationEditor.submitModal.checking");
  try {
    const saved = await teCommitPendingSave();
    if (!saved) {
      await showAlert(i18n.t("translationEditor.refreshError", { error: "Draft could not be saved" }));
      return;
    }
    if (teState.targetFromFallback) {
      // Locale files exist on main but the published manifest snapshot has not
      // caught up yet. Sending now would let two submissions race the same
      // snapshot; the background poll retries every 15 seconds.
      await showAlert(i18n.t("translationEditor.submitModal.waitingForResult"));
      return;
    }
    const lang = teNormalizeLang(teState.currentLang || teElements.languageSelect.value);
    const languageEntry = teState.languages.find((entry) => entry.lang === lang);
    if (teSubmissionIsBlocked(languageEntry)) {
      await showAlert(i18n.t("translationEditor.submitModal.notPublished"));
      return;
    }
    const drafts = await teLoadAllDrafts();
    const prefix = `${lang}/`;
    const pendingDrafts = Object.entries(drafts).filter(
      ([key, draft]) => key.startsWith(prefix) && draft.status !== "submitted" && draft.entries && Object.keys(draft.entries).length,
    );
    if (!pendingDrafts.length) {
      await showAlert(i18n.t("translationEditor.submitModal.noLanguageChanges"));
      return;
    }

    const submissions = [];
    const blockedKeys = [];
    const errors = [];
    const warnings = [];
    const issues = [];
    try {
      const manifest = await teFetchManifest();
      // Fetch source metadata once; the rename map is namespace-scoped and must
      // be resolved with the loop-local namespace, not an out-of-scope name.
      const sourceMeta = await teFetchSourceMetaAtSnapshot(manifest).catch(() => null);
      const openPrs = await teLoadOpenPrs(true);
      // Scope pending keys by language/namespace: the same key in another
      // language's PR is not a conflict for this submission.
      const pendingKeys = new Map();
      openPrs.forEach((pr) => {
        for (const [fileKey, values] of Object.entries(pr.entries)) {
          if (!pendingKeys.has(fileKey)) pendingKeys.set(fileKey, new Set());
          Object.keys(values).forEach((key) => pendingKeys.get(fileKey).add(key));
        }
      });

      for (const [key, draft] of pendingDrafts) {
        const namespace = key.slice(prefix.length).replace(/\.json$/, "");
        // Use the same snapshot-pinned, sha-verified source as loading. The
        // mutable main branch could otherwise change hashes under the draft.
        const [sourceRaw, target] = await Promise.all([teFetchMainSource(namespace), teFetchSnapshotTarget(manifest, lang, namespace, true)]);
        const targetFile = { text: target.text || "", json: target.json };
        const sourceFlat = teFlattenTranslations(sourceRaw.json);
        const targetFlat = teFlattenTranslations(targetFile.json);
        if (targetFile.text) {
          teValidateLocaleSyntax(targetFile.text).forEach((issue) => {
            issues.push(issue);
            errors.push(...teQaIssueLabel(issue));
          });
        }
        const renames = teNamespaceRenames(sourceMeta, namespace) || {};
        const { changes, blocked, validation } = await teBuildPreviewChanges({
          draftEntries: await teRemapDraftRenames(draft.entries, renames, sourceFlat),
          sourceFlat,
          targetFlat,
          pendingKeys,
          lang,
          namespace,
          warnings,
          isNewTarget: !target.text,
        });
        blocked.forEach((entry) => blockedKeys.push({ ...entry, namespace }));
        if (!changes.length) continue;

        // Key errors are shown in the blocked list instead of disabling submit.
        warnings.push(...validation.warnings);
        issues.push(...(validation.issues || []).filter((issue) => issue.severity === "warning"));

        const submission = await teBuildSubmission({
          lang,
          ns: namespace,
          changes,
          baseCommit: manifest.snapshot,
          sourceCommit: manifest.source.commit,
        });
        if (!submission) {
          warnings.push(i18n.t("translationEditor.qa.sourceFreshness", { key: changes[0].key }));
          continue;
        }
        submission.guard = teBuildSubmissionGuard({
          manifest,
          target,
          submission,
          targetFlat,
          isNewTarget: !target.text,
        });
        submissions.push(submission);
      }
    } catch (err) {
      errors.push(i18n.t("translationEditor.refreshError", { error: err.message }));
    }
    if (!submissions.length && !errors.length && !blockedKeys.length) {
      await showAlert(i18n.t("translationEditor.submitModal.noChanges"));
      return;
    }
    teShowSubmitModal({ lang, files: submissions, blocked: blockedKeys, errors, warnings, issues });
  } finally {
    teState.submitPreviewBusy = false;
    teElements.submitBtn.disabled = false;
    teElements.submitBtn.textContent = submitLabel;
  }
}

function teShowImportModal({ acceptedByLang, rejected, errors, acceptedCount }) {
  const body = document.createElement("div");
  const summary = document.createElement("div");
  summary.textContent = i18n.t("translationEditor.importModal.accepted", { count: acceptedCount });
  body.appendChild(summary);
  if (rejected.length) {
    const warning = document.createElement("div");
    warning.className = "contribute-status warning";
    warning.textContent = i18n.t("translationEditor.importModal.rejected", {
      count: rejected.length,
    });
    body.appendChild(warning);
  }
  if (errors.length) {
    const failed = document.createElement("div");
    failed.className = "contribute-status error";
    failed.textContent = i18n.t("translationEditor.refreshError", { error: errors.join(", ") });
    body.appendChild(failed);
  }

  const confirm = document.createElement("button");
  confirm.className = "btn btn-primary";
  confirm.textContent = i18n.t("translationEditor.importModal.confirm");
  confirm.addEventListener("click", async () => {
    confirm.disabled = true;
    try {
      // A pending debounced save would otherwise overwrite the imported entries.
      await teCommitPendingSave();
      for (const [lang, drafts] of Object.entries(acceptedByLang)) {
        for (const [namespace, entries] of Object.entries(drafts)) {
          const file = `${namespace}.json`;
          const existing = (await teLoadDraft(lang, file)) || { entries: {} };
          const merged = { ...(existing.entries || {}) };
          for (const [key, entry] of Object.entries(entries)) {
            const previous = merged[key];
            merged[key] =
              previous && previous.target === entry.target
                ? {
                    ...entry,
                    ...(previous.reconfirmed ? { reconfirmed: true } : {}),
                  }
                : entry;
          }
          await teSaveDraft(lang, file, merged);
        }
      }
      modal.remove();
      const activeLang = teState.currentLang || teElements.languageSelect.value;
      if (activeLang && acceptedByLang[activeLang]) {
        await teLoadCurrentFile(true);
      }
    } catch (err) {
      await showAlert(i18n.t("common.error"), `Import failed to save: ${String(err.message || err)}`, "danger");
      modal.remove();
    }
  });
  const modal = createContentModal(i18n.t("translationEditor.importLocale"), body, "", [confirm]);
  void teActivateStatusScroll(body);
}
