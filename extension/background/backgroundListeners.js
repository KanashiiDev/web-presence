// UserScript Memo Store (setMemo / getMemo): tab-scoped, memory-only
const MEMO_LIMITS = { scripts: 20, scopes: 10, keys: 50, valueLength: 8192 };
const MEMO_FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const memoStore = new Map(); // tabId -> { host, scripts: Map<scriptId, Map<scope, bucket>> }

const memoHostOf = (url) => normalizeHost(url) || null;

const memoScopeOf = (scope) => {
  let s = null;
  if (typeof scope === "number") s = Number.isFinite(scope) ? String(scope) : null;
  else if (typeof scope === "string") s = scope.trim() || null;
  if (!s || s.length > 128 || MEMO_FORBIDDEN.has(s)) return null;
  return s;
};

const memoIdOf = (id) => (typeof id === "string" && id.length > 0 && id.length <= 128 && !MEMO_FORBIDDEN.has(id) ? id : null);

// Returns the tab's memo entry. A host change drops the old entry. Only the top frame may use memo.
const memoEntryFor = (sender, create) => {
  const tabId = sender?.tab?.id;
  const host = memoHostOf(sender?.tab?.url || sender?.url);
  if (sender?.frameId !== 0 || typeof tabId !== "number" || tabId < 0 || !host) return null;

  let entry = memoStore.get(tabId);
  if (entry && entry.host !== host) {
    memoStore.delete(tabId);
    entry = undefined;
  }
  if (!entry && create) {
    entry = { host, scripts: new Map() };
    memoStore.set(tabId, entry);
  }
  return entry || null;
};

const memoSet = (sender, req) => {
  const scriptId = memoIdOf(req.scriptId);
  const scope = memoScopeOf(req.scope);
  const data = req.data;
  if (!scriptId || !scope || !data || typeof data !== "object" || Array.isArray(data)) return { ok: false };

  const entry = memoEntryFor(sender, true);
  if (!entry) return { ok: false };

  let scopes = entry.scripts.get(scriptId);
  if (!scopes) {
    if (entry.scripts.size >= MEMO_LIMITS.scripts) entry.scripts.delete(entry.scripts.keys().next().value);
    scopes = new Map();
    entry.scripts.set(scriptId, scopes);
  }

  // LRU: the scope used last moves to the end
  let bucket = scopes.get(scope);
  if (bucket) {
    scopes.delete(scope);
  } else {
    if (scopes.size >= MEMO_LIMITS.scopes) scopes.delete(scopes.keys().next().value);
    bucket = Object.create(null);
  }
  scopes.set(scope, bucket);

  for (const [key, value] of Object.entries(data)) {
    if (!key || key.length > 128 || MEMO_FORBIDDEN.has(key)) continue;
    if (value === null || value === undefined) {
      delete bucket[key];
      continue;
    }
    let length;
    try {
      length = JSON.stringify(value).length;
    } catch {
      continue;
    }
    if (length > MEMO_LIMITS.valueLength) continue;
    if (!(key in bucket) && Object.keys(bucket).length >= MEMO_LIMITS.keys) continue;
    bucket[key] = value;
  }
  return { ok: true };
};

const memoGet = (sender, req) => {
  const out = {};
  const scriptId = memoIdOf(req.scriptId);
  const scopes = scriptId ? memoEntryFor(sender, false)?.scripts.get(scriptId) : null;
  if (scopes) {
    for (const [scope, bucket] of scopes) out[scope] = { ...bucket };
  }
  return { ok: true, data: out };
};

// UserScript Actions
const handleListUserScripts = async (req) => {
  const { showStoreParsers, showOnlyStore } = req;
  logInfo("[background:handleListUserScripts]: Fetching scripts...");
  const scripts = await scriptManager.storage.getScripts();
  const filteredScripts = showOnlyStore
    ? scripts.filter((script) => script.storeFilePath)
    : showStoreParsers
      ? scripts
      : scripts.filter((script) => !script.storeFilePath);

  const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
  const scriptsWithStatus = filteredScripts.map((script) => ({
    ...script,
    enabled: parserEnabledState[`enable_${script.id}`] !== false,
  }));
  logInfo("[background:handleListUserScripts]: Script list fetched successfully. Count:", scriptsWithStatus.length);
  return { ok: true, list: scriptsWithStatus };
};

const handleSaveUserScript = async (req) => {
  const scriptData = req.script;
  const previousId = req.previousId;
  logInfo("[background:handleSaveUserScript]: Saving script id:", scriptData?.id, "previousId:", previousId ?? "none");
  const fromImport = req.fromImport;
  const scriptsList = await scriptManager.storage.getScripts();

  if (Array.isArray(scriptData.domain)) {
    scriptData.domain = scriptData.domain.map(cleanDomain).filter(Boolean);
  } else if (typeof scriptData.domain === "string") {
    const rawDomains = scriptData.domain.split(",");
    scriptData.domain = rawDomains.length > 1 ? rawDomains.map(cleanDomain).filter(Boolean) : cleanDomain(scriptData.domain);
  }

  if (previousId) {
    const prevIndex = scriptsList.findIndex((s) => s.id === previousId);
    if (prevIndex >= 0) {
      await scriptManager.unregisterUserScript(scriptsList[prevIndex]);

      // Transfer old settings
      const {
        parserSettings = {},
        parserEnabledState = {},
        [GLOBAL_SETTINGS_OPTOUT_KEY]: globalSettingsOptOut = {},
      } = await browser.storage.local.get(["parserSettings", "parserEnabledState", GLOBAL_SETTINGS_OPTOUT_KEY]);

      const enableSettings = parserEnabledState[`enable_${previousId}`] !== false;
      const oldSettings = {
        [`enable_${previousId}`]: enableSettings,
        [`settings_${previousId}`]: parserSettings[`settings_${previousId}`],
        globalOptOut: globalSettingsOptOut?.[previousId],
      };

      scriptsList.splice(prevIndex, 1);
      await scriptManager.storage.saveScripts(scriptsList);
      scriptData._oldSettings = oldSettings;
    }
  }

  // Normalize URL patterns
  scriptData.urlPatterns = scriptData.urlPatterns ? PatternValidator.normalizePatterns(scriptData.urlPatterns) : ["/.*/"];

  // Saving Script
  const newIndex = scriptsList.findIndex((s) => s.id === scriptData.id);

  // Duplicate content check
  const contentDuplicate = scriptsList.find(
    (s) =>
      s.id !== (previousId || scriptData.id) &&
      s.title === scriptData.title &&
      s.domain?.toString() === scriptData.domain?.toString() &&
      JSON.stringify(s.urlPatterns) === JSON.stringify(scriptData.urlPatterns),
  );

  if (!fromImport && !scriptData.storeFilePath && (contentDuplicate || (newIndex >= 0 && !previousId))) {
    logInfo("[background:handleSaveUserScript]: Duplicate detected, aborting save for:", scriptData.id);
    return { ok: false, error: "userscript.editor.warn.saveFailed.duplicate" };
  }

  const newScript = {
    ...scriptData,
    lastUpdated: Date.now(),
  };

  delete newScript._oldSettings;

  if (newIndex >= 0) {
    await scriptManager.unregisterUserScript(scriptsList[newIndex]);
    scriptsList[newIndex] = newScript;
  } else {
    newScript.created = Date.now();
    scriptsList.push(newScript);
  }

  await scriptManager.storage.saveScripts(scriptsList);

  // Enable Settings
  const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
  const isEnabled = parserEnabledState[`enable_${scriptData.id}`] !== false;

  // Transfer old settings
  if (scriptData._oldSettings) {
    const { _oldSettings } = scriptData;

    // Enable flag
    if (_oldSettings[`enable_${previousId}`] !== undefined) {
      const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
      parserEnabledState[`enable_${scriptData.id}`] = _oldSettings[`enable_${previousId}`];
      await browser.storage.local.set({ parserEnabledState });
    }

    // Parser settings
    if (_oldSettings[`settings_${previousId}`]) {
      const { parserSettings = {} } = await browser.storage.local.get("parserSettings");
      parserSettings[`settings_${scriptData.id}`] = _oldSettings[`settings_${previousId}`];
      await browser.storage.local.set({ parserSettings });
    }

    if (previousId && previousId !== scriptData.id) {
      await removeGlobalSettingsStateForParser(previousId);
      const { [GLOBAL_SETTINGS_OPTOUT_KEY]: globalSettingsOptOut = {} } = await browser.storage.local.get(GLOBAL_SETTINGS_OPTOUT_KEY);
      if (_oldSettings.globalOptOut) {
        await browser.storage.local.set({ [GLOBAL_SETTINGS_OPTOUT_KEY]: { ...globalSettingsOptOut, [scriptData.id]: _oldSettings.globalOptOut } });
      }
    }

    delete scriptData._oldSettings;
  }

  // Register / Unregister
  try {
    let isRegistered = false;
    if (isEnabled) {
      const registerResult = await scriptManager.registerUserScript(scriptData);
      isRegistered = registerResult?.ok && !registerResult.skipped;
      logInfo("[background:handleSaveUserScript]: Register result for", scriptData.id, "- ok:", registerResult?.ok, "skipped:", registerResult?.skipped ?? false);
    } else {
      await scriptManager.unregisterUserScript(scriptData);
      logInfo("[background:handleSaveUserScript]: Script disabled, unregistered:", scriptData.id);
    }

    // Save current status
    const updatedList = await scriptManager.storage.getScripts();
    const updatedScript = updatedList.find((s) => s.id === scriptData.id);
    if (updatedScript) {
      updatedScript.registered = isRegistered;
      await scriptManager.storage.saveScripts(updatedList);
    }

    return { ok: true, script: { ...scriptData, registered: isRegistered } };
  } catch (err) {
    logError("[background:userScript]: Error during register/unregister after save:", err);
    return { ok: false, error: err.message };
  }
};

const handleDeleteUserScript = async (req) => {
  logInfo("[background:handleDeleteUserScript]: Deleting script id:", req.id);
  const scriptsList = await scriptManager.storage.getScripts();
  const deleteIndex = scriptsList.findIndex((s) => s.id === req.id);

  if (deleteIndex === -1) {
    logInfo("[background:handleDeleteUserScript]: Script not found:", req.id);
    return { ok: false, error: "[background:userScript]: Script not found" };
  }

  // Unregister
  await scriptManager.unregisterUserScript(scriptsList[deleteIndex]);

  // Clear browser storage
  const parserList = (await browser.storage.local.get("parserList")).parserList || [];
  const filteredParserList = parserList.filter((p) => p.id !== scriptsList[deleteIndex].id);
  await browser.storage.local.set({ parserList: filteredParserList });

  // Remove enable flag
  const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
  const enableKey = `enable_${scriptsList[deleteIndex].id}`;
  delete parserEnabledState[enableKey];
  await browser.storage.local.set({ parserEnabledState });

  // Remove settings from parserSettings
  const { parserSettings = {} } = await browser.storage.local.get("parserSettings");
  const settingsKey = `settings_${scriptsList[deleteIndex].id}`;

  if (settingsKey in parserSettings) {
    delete parserSettings[settingsKey];
    await browser.storage.local.set({ parserSettings });
  }

  await removeGlobalSettingsStateForParser(scriptsList[deleteIndex].id);

  // Delete from the list
  scriptsList.splice(deleteIndex, 1);
  await scriptManager.storage.saveScripts(scriptsList);

  return { ok: true };
};

const handleRegisterUserScript = async (req) => {
  logInfo("[background:handleRegisterUserScript]: Registering script id:", req.id);
  const scriptsList = await scriptManager.storage.getScripts();
  const scriptToRegister = scriptsList.find((s) => s.id === req.id);

  if (!scriptToRegister) {
    logInfo("[background:handleRegisterUserScript]: Script not found:", req.id);
    return { ok: false, error: "Script not found" };
  }

  const registerResult = await scriptManager.registerUserScript(scriptToRegister);
  logInfo("[background:handleRegisterUserScript]: Result for", req.id, "- ok:", registerResult.ok, "skipped:", registerResult.skipped);

  if (!registerResult.ok) {
    return { ok: false, error: registerResult.error };
  }

  // Update registration status
  scriptToRegister.registered = !registerResult.skipped;
  await scriptManager.storage.saveScripts(scriptsList);

  return {
    ok: true,
    registered: !registerResult.skipped,
    registrationId: scriptToRegister.id,
  };
};

const handleUnregisterUserScript = async (req) => {
  logInfo("[background:handleUnregisterUserScript]: Unregistering script id:", req.id);
  const scriptsList = await scriptManager.storage.getScripts();
  const scriptToUnregister = scriptsList.find((s) => s.id === req.id);

  if (!scriptToUnregister) {
    logInfo("[background:handleUnregisterUserScript]: Script not found:", req.id);
    return { ok: false, error: "Script not found" };
  }

  const unregisterResult = await scriptManager.unregisterUserScript(scriptToUnregister);

  if (!unregisterResult.ok) {
    return { ok: false, error: unregisterResult.error };
  }

  scriptToUnregister.registered = false;
  await scriptManager.storage.saveScripts(scriptsList);

  return { ok: true };
};

const handleToggleUserScript = async (req) => {
  logInfo("[background:handleToggleUserScript]: Toggle script id:", req.id, "enabled:", req.enabled);
  const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
  const enableKey = `enable_${req.id}`;
  const isEnabled = parserEnabledState[enableKey] !== false;
  const newEnabledState = req.enabled !== undefined ? req.enabled : !isEnabled;

  if (newEnabledState) {
    delete parserEnabledState[enableKey];
  } else {
    parserEnabledState[enableKey] = false;
  }
  await browser.storage.local.set({ parserEnabledState });

  const scriptsList = await scriptManager.storage.getScripts();
  const script = scriptsList.find((s) => s.id === req.id);

  let registerError = null;

  if (script) {
    if (newEnabledState) {
      const result = await scriptManager.registerUserScript(script);
      script.registered = result.ok && !result.skipped;
      // Enable state persists even when registration fails.
      if (!result.ok) {
        registerError = result.error || "Registration failed";
      }
    } else {
      await scriptManager.unregisterUserScript(script, true);
      script.registered = false;
    }

    await scriptManager.storage.saveScripts(scriptsList);
  }

  return {
    ok: true,
    enabled: newEnabledState,
    registered: script ? script.registered : false,
    ...(registerError && { error: registerError }),
  };
};

// GitHub Store Handlers
/** Lists all registered repositories */
const handleStoreListRepos = async () => {
  try {
    const list = await storeService.listRepos();
    return { ok: true, list };
  } catch (err) {
    logError("[background:githubStore]: handleStoreListRepos:", err);
    return { ok: false, error: err.message };
  }
};

/** Adds a new GitHub repo. */
const handleStoreAddRepo = async (req) => {
  if (!req.url?.trim()) return { ok: false, error: "URL required" };
  try {
    return await storeService.addRepo(req.url.trim());
  } catch (err) {
    logError("[background:githubStore]: handleStoreAddRepo:", err);
    return { ok: false, error: err.message };
  }
};

/** Removes the repo */
const handleStoreRemoveRepo = async (req) => {
  if (!req.repoId) return { ok: false, error: "repoId required" };

  if (req.repoId === "KanashiiDev__web-presence-activities__main") {
    return { ok: false, error: "[background:githubStore]: The default main repository cannot be deleted from the system!" };
  }

  try {
    const scriptsList = await scriptManager.storage.getScripts();
    const scriptsToDelete = scriptsList.filter((s) => s.storeRepoId === req.repoId);
    logInfo("[background:handleStoreRemoveRepo]: Removing repo:", req.repoId, "- scripts to delete:", scriptsToDelete.length);

    for (const script of scriptsToDelete) {
      await handleDeleteUserScript({ id: script.id });
    }

    const result = await storeService.removeRepo(req.repoId);

    if (scriptsToDelete.length > 0) {
      await parserReady(true).catch(() => {});
    }

    return result;
  } catch (err) {
    logError("[background:githubStore]: handleStoreRemoveRepo:", err);
    return { ok: false, error: err.message };
  }
};

/** Checks for updates for all repositories */
const handleStoreCheckUpdates = async () => {
  try {
    logInfo("[background:handleStoreCheckUpdates]: Checking all repos for updates");
    const result = await storeService.checkAllReposForUpdates();

    return result;
  } catch (err) {
    logError("[background:githubStore]: handleStoreCheckUpdates:", err);
    return { ok: false, error: err.message };
  }
};

/** Single repo update check. */
const handleStoreCheckRepoUpdates = async (req) => {
  if (!req.repoId) return { ok: false, error: "repoId required" };
  try {
    return await storeService.checkRepoForUpdates(req.repoId);
  } catch (err) {
    logError("[background:githubStore]: handleStoreCheckRepoUpdates:", err);
    return { ok: false, error: err.message };
  }
};

const decryptStoreScript = (scriptObj) => {
  if (!scriptObj) return scriptObj;
  const encodedLiterals = wpFindEncryptedLiterals(scriptObj.code);
  const encodedLocales = wpFindEncryptedLocaleValues(scriptObj.locales);
  const domains = [scriptObj.domain].flat().filter(Boolean);
  const hasEncodedField =
    [scriptObj.id, scriptObj.title, scriptObj.description, scriptObj.homepage].some(wpIsEncoded) ||
    domains.some(wpIsEncoded) ||
    encodedLiterals.length > 0 ||
    encodedLocales.length > 0;
  if (!hasEncodedField) return scriptObj;

  scriptObj.wpEncryption = {
    v: 1,
    cipher: {
      id: scriptObj.id,
      domain: domains,
      title: scriptObj.title,
      description: scriptObj.description,
      homepage: scriptObj.homepage,
      literals: encodedLiterals,
      locales: encodedLocales,
    },
  };
  scriptObj.id = wpDecodeField(scriptObj.id);
  scriptObj.domain = Array.isArray(scriptObj.domain) ? scriptObj.domain.map((entry) => wpDecodeField(entry)) : wpDecodeField(scriptObj.domain);
  scriptObj.title = wpDecodeField(scriptObj.title);
  scriptObj.description = wpDecodeField(scriptObj.description);
  scriptObj.homepage = wpDecodeField(scriptObj.homepage);
  scriptObj.code = wpDecodeLiterals(scriptObj.code);
  if (scriptObj.locales) scriptObj.locales = wpDecodeLocales(scriptObj.locales);
  scriptObj.encryptActivityInfo = true;
  return scriptObj;
};

/**
 * Installs a script from the Store.
 * req.repoId    → repo
 * req.scriptMeta → the script object in index.json
 */
const handleStoreInstallScript = async (req) => {
  if (!req.repoId) return { ok: false, error: "repoId required" };
  if (!req.scriptMeta?.file) return { ok: false, error: "scriptMeta.file required" };
  try {
    logInfo("[background:handleStoreInstallScript]: Installing", req.scriptMeta?.file, "from repo:", req.repoId);
    const result = await storeService.installScript(req.repoId, req.scriptMeta);

    if (result.ok && result.scriptObj) {
      const saveResult = await handleSaveUserScript({
        script: decryptStoreScript(result.scriptObj),
        previousId: null,
      });
      if (saveResult.ok) {
        await parserReady(true).catch(() => {});
      }
      return saveResult;
    }
    return result;
  } catch (err) {
    logError("[background:githubStore]: handleStoreInstallScript:", err);
    return { ok: false, error: err.message };
  }
};

const handleStoreUpdateScript = async (req) => {
  if (!req.repoId) return { ok: false, error: "repoId required" };
  if (!req.scriptMeta?.file) return { ok: false, error: "scriptMeta.file required" };
  try {
    logInfo("[background:handleStoreUpdateScript]: Updating", req.scriptMeta?.file, "from repo:", req.repoId);
    const result = await storeService.updateScript(req.repoId, req.scriptMeta);

    if (result.ok && result.scriptObj) {
      const saveResult = await handleSaveUserScript({
        script: decryptStoreScript(result.scriptObj),
        previousId: result.previousId,
      });
      if (saveResult.ok) {
        await parserReady(true).catch(() => {});
      }
      return saveResult;
    }
    return result;
  } catch (err) {
    logError("[background:githubStore]: handleStoreUpdateScript:", err);
    return { ok: false, error: err.message };
  }
};

const handleStoreBatchUpdate = async (req) => {
  if (!Array.isArray(req.updates) || !req.updates.length) {
    return { ok: false, error: "updates array required" };
  }
  logInfo("[background:handleStoreBatchUpdate]: Batch updating", req.updates.length, "scripts");

  const results = { successful: [], failed: [] };

  for (const { repoId, scriptMeta } of req.updates) {
    const r = await handleStoreUpdateScript({ repoId, scriptMeta }).catch((err) => ({
      ok: false,
      error: err.message,
    }));

    if (r.ok) {
      results.successful.push(scriptMeta.id || scriptMeta.title);
    } else {
      results.failed.push({ id: scriptMeta.id || scriptMeta.title, error: r.error });
    }
  }

  if (results.successful.length) {
    logInfo("[background:handleStoreBatchUpdate]: Completed - successful:", results.successful.length, "failed:", results.failed.length);
    await parserReady(true).catch(() => {});
  }

  return { ok: true, ...results };
};

/**
 * Returns information about the script in the Store (whether it is installed, whether it is up to date).
 * req.repoId    → repo
 * req.scriptId  → the id in index.json
 */
const handleStoreGetScriptStatus = async (req) => {
  if (!req.repoId || !req.scriptId) return { ok: false, error: "repoId and scriptId required" };

  try {
    const installedList = (await browser.storage.local.get("userScriptsList")).userScriptsList || [];
    const local = installedList.find((s) => s.id === req.scriptId || s.storeScriptId === req.scriptId);

    const repos = await storeService._loadRepos();
    const repo = repos[req.repoId];
    const remoteMeta = repo?.scripts?.find((s) => s.id === req.scriptId);

    return {
      ok: true,
      installed: !!local,
      hasUpdate: local && remoteMeta ? storeService._isNewer(remoteMeta.version, local.version) : false,
      localVersion: local?.version || null,
      remoteVersion: remoteMeta?.version || null,
    };
  } catch (err) {
    logError("[background:githubStore]: handleStoreGetScriptStatus:", err);
    return { ok: false, error: err.message };
  }
};

const handleStoreRemoveScript = async (req) => {
  if (!req.scriptId) return { ok: false, error: "scriptId required" };

  try {
    const scriptsList = await scriptManager.storage.getScripts();
    const scriptToDelete = scriptsList.find((s) => s.id === req.scriptId || s.storeScriptId === req.scriptId);

    if (!scriptToDelete) {
      return { ok: false, error: "Script not found" };
    }

    const result = await handleDeleteUserScript({ id: scriptToDelete.id });

    if (result.ok) {
      await parserReady(true).catch(() => {});
    }

    return result;
  } catch (err) {
    logError("[background:githubStore]: handleStoreRemoveScript:", err);
    return { ok: false, error: err.message };
  }
};

// History Actions
const handleAddToHistory = async (req) => {
  await addToHistory(req.data);
  return { ok: true };
};

const handleLoadHistory = async () => {
  const history = await historyData();
  return { ok: true, data: history };
};

const handleSaveHistory = async (req) => {
  await saveHistory(req.data);
  return { ok: true };
};

const handleFilterHistoryReplace = async (request) => {
  const action = request.mode || "update";
  const entries = Array.isArray(request.entries) ? request.entries : [];
  const parsers = Array.isArray(request.parsers) ? request.parsers : [];
  const parserList = Array.isArray(request.parserList) ? request.parserList : [];

  // Check for empty entries
  if (!entries.length) {
    return { ok: true, count: 0, message: "No entries provided" };
  }

  // At least one entry must have either the artist or the title filled in
  const hasValidEntry = entries.some(
    (e) => (typeof e.artist === "string" && e.artist.trim() && e.artist.trim() !== "*") || (typeof e.title === "string" && e.title.trim() && e.title.trim() !== "*"),
  );
  if (!hasValidEntry) {
    return { ok: false, count: 0, error: "At least one entry must have artist or title" };
  }

  // Load current history entries
  let history;
  try {
    history = await loadHistory();
  } catch (err) {
    return { ok: false, count: 0, error: "Failed to load history: " + err.message };
  }

  if (!Array.isArray(history) || history.length === 0) {
    return { ok: true, count: 0, message: "History is empty" };
  }

  // Convert parser IDs to source names
  const sourceNames = new Set();
  const applyToAll = parsers.includes("*");

  if (!applyToAll) {
    // Error if the parser list is empty
    if (!parsers.length) return { ok: false, count: 0, error: "No parsers specified" };

    parsers.forEach((id) => {
      const parser = parserList.find((p) => p.id === id);
      if (parser) {
        const domainStr = Array.isArray(parser.domain) ? parser.domain[0] : parser.domain;
        const name = (parser.title || domainStr || "").toLowerCase().trim();
        if (name) sourceNames.add(name);
      }
    });

    // Error if no source is found
    if (sourceNames.size === 0) return { ok: false, count: 0, error: "No valid sources found" };
  }

  let changeCount = 0;
  const indicesToRemove = new Set();

  // Find the matches in history for each replace entry
  entries.forEach((entry) => {
    const origA = typeof entry.artist === "string" ? entry.artist.trim().toLowerCase() : "";
    const origT = typeof entry.title === "string" ? entry.title.trim().toLowerCase() : "";
    const newA = typeof entry.replaceArtist === "string" ? entry.replaceArtist.trim() : "";
    const newT = typeof entry.replaceTitle === "string" ? entry.replaceTitle.trim() : "";

    if (action === "update" && !newA && !newT) {
      return;
    }
    if (action === "revert" && !origA && !origT) {
      return;
    }
    if (!origA && !origT) {
      return;
    }

    history.forEach((record, idx) => {
      const histA = typeof record.a === "string" ? record.a.trim().toLowerCase() : "";
      const histT = typeof record.t === "string" ? record.t.trim().toLowerCase() : "";
      const histS = typeof record.s === "string" ? record.s.trim().toLowerCase() : "";

      let hasConcreteMatch = false;

      if (action === "revert") {
        const replaceA = newA.toLowerCase();
        const replaceT = newT.toLowerCase();

        const hasA = replaceA && replaceA !== "*";
        const hasT = replaceT && replaceT !== "*";

        if (hasA && hasT) {
          hasConcreteMatch = histA === replaceA && histT === replaceT;
        } else if (hasA) {
          hasConcreteMatch = histA === replaceA;
        } else if (hasT) {
          hasConcreteMatch = histT === replaceT;
        } else {
          hasConcreteMatch = false;
        }
      } else {
        const hasOrigA = origA && origA !== "*";
        const hasOrigT = origT && origT !== "*";

        if (hasOrigA && hasOrigT) {
          hasConcreteMatch = histA === origA && histT === origT;
        } else if (hasOrigA) {
          hasConcreteMatch = histA === origA;
        } else if (hasOrigT) {
          hasConcreteMatch = histT === origT;
        }
      }

      if (!hasConcreteMatch) return;

      // Source matching check
      let sourceOk = applyToAll;
      if (!applyToAll) {
        for (const s of sourceNames) {
          if (s.length >= 3 && histS.length >= 3 && (histS.includes(s) || s.includes(histS))) {
            sourceOk = true;
            break;
          }
        }
      }
      if (!sourceOk) return;

      if (action === "update") {
        let changed = false;
        if (newA && newA !== record.a) {
          record.a = newA;
          changed = true;
        }
        if (newT && newT !== record.t) {
          record.t = newT;
          changed = true;
        }
        if (changed) changeCount++;
      } else if (action === "revert") {
        let changed = false;
        // Revert to original values
        if (origA && origA !== record.a.toLowerCase()) {
          record.a = entry.artist.trim();
          changed = true;
        }
        if (origT && origT !== record.t.toLowerCase()) {
          record.t = entry.title.trim();
          changed = true;
        }
        if (changed) changeCount++;
      } else if (action === "clean") {
        indicesToRemove.add(idx);
        changeCount++;
      }
    });
  });

  if (changeCount > 0) {
    if (action === "clean") {
      Array.from(indicesToRemove)
        .sort((a, b) => b - a)
        .forEach((i) => history.splice(i, 1));
    }

    try {
      await saveHistory(history);
    } catch (err) {
      return { ok: false, count: 0, error: "Failed to save history: " + err.message };
    }
  }

  return {
    ok: true,
    count: changeCount,
    message:
      changeCount > 0
        ? action === "update"
          ? `${changeCount} record(s) updated`
          : action === "revert"
            ? `${changeCount} record(s) reverted`
            : `${changeCount} record(s) removed`
        : `No matching records found to ${action}`,
  };
};

const handleAddHistoryToServer = async ({ image, title, artist, source, link, date, mode }) => {
  try {
    const response = await serverPost("/add-history", {
      title,
      artist,
      image: image || "",
      source: source || "",
      link: link || "",
      date,
      mode,
    });

    if (!response.ok) {
      throw new Error(`Server responded with ${response.status}`);
    }

    const result = await response.json();
    return { ok: result.success, action: result.action };
  } catch (err) {
    logError("[background:handleAddHistoryToServer]: Add history error:", err);
    return { ok: false, error: err.message };
  }
};

const handleSyncHistory = async () => {
  logInfo("[background:handleSyncHistory]: Starting history sync with server");
  try {
    const history = await loadHistory();
    const fullHistory = history.map((entry) => ({
      title: entry.t || "",
      artist: entry.a || "",
      image: entry.i || "",
      source: entry.s || "",
      link: entry.u || "",
      date: entry.p,
      mode: entry.m,
      total_listened_ms: entry.ms || 0,
    }));

    const response = await serverPost("/sync-history", { history: fullHistory });

    if (!response.ok) {
      throw new Error(`Server responded with ${response.status}`);
    }

    const result = await response.json();

    if (result.success && Array.isArray(result.serverHistory)) {
      const shortHistory = result.serverHistory
        .reduce((acc, entry) => {
          const title = entry.title?.trim();
          const artist = entry.artist?.trim();
          const source = entry.source?.trim();

          if (title && artist && source) {
            acc.push({
              t: title,
              a: artist,
              i: entry.image || "",
              s: source,
              u: entry.link || "",
              p: entry.date,
              m: entry.mode,
              ms: entry.total_listened_ms || 0,
            });
          }

          return acc;
        }, [])
        .reverse();

      await saveHistory(shortHistory);
    }

    return {
      ok: true,
      synced: true,
      count: result.count || 0,
    };
  } catch (err) {
    logError("[background:handleSyncHistory]: History sync error:", err);
    return { ok: false, error: err.message };
  }
};

const handleSyncDeleteToServer = async (req) => {
  const deletedEntries = req.data;
  try {
    const serverEntries = deletedEntries.map((entry) => ({
      title: entry.t || "",
      artist: entry.a || "",
      date: entry.p,
    }));

    await serverPost("/delete-history-entries", { entries: serverEntries });
    return { ok: true };
  } catch (err) {
    logError("[background:handleSyncDeleteToServer]: Server history delete error:", err);
    return { ok: false };
  }
};

// Activity Info
const handleGetActivityInfo = async () => {
  const map = state.activeTabMap;
  if (map.size === 0) {
    return { ok: false, error: "No active tab map or it's empty" };
  }

  // Iterate over the Map to find the current activity
  for (const [key, value] of map.entries()) {
    const current = value;
    if (current && current.title && current.artist) {
      return { ok: true, data: current };
    }
  }

  return { ok: false, error: "No current activity" };
};

// Update RPC
const handleUpdateRpc = async (req, sender) => {
  // While the custom status is enabled it owns Discord RPC - tab activities are suppressed, but each
  // incoming update acts as a heartbeat to re-assert the custom activity (survives server restarts).
  if (state.customStatusEnabled) {
    await sendCustomStatusUpdate();
    return { ok: true, suppressed: true };
  }

  const tab = await getSenderTab(sender);
  if (!tab) {
    logInfo("[background]: No tab info from sender, skipping:", req);
    return { ok: false, error: "No tab info" };
  }

  const tabId = tab.id;
  // Get the tab info
  let tabInfo;
  try {
    tabInfo = await browser.tabs.get(tabId);
  } catch {
    return { ok: false, error: "Tab not found" };
  }

  // The opener of a tracked tab stops competing, so the opened tab owns the activity.
  if (openedTabIsSuppressedSource(tabId)) {
    return { ok: true, suppressed: true };
  }

  const now = Date.now();
  const { title, artist, progress, duration } = req.data;
  const current = state.activeTabMap.get(tabId) || {};
  let parserId = current.parserId || openedTabScriptId(tabId);

  // Match the parser via the tab URL
  if (tabInfo.url) {
    try {
      const url = new URL(tabInfo.url);
      const hostname = normalizeHost(url.hostname);

      const exactMatch = state.parserList.find((p) => {
        try {
          const domains = Array.isArray(p.domain) ? p.domain : [p.domain];
          return domains.some((d) => isDomainMatch(d, hostname));
        } catch {
          return false;
        }
      });

      if (exactMatch) parserId = exactMatch.id;
    } catch {}
  }

  // 1️) Audible check
  const isAudible = tabInfo.audible ?? false;
  const isPlaying = !!(isAudible || req.data?.isPlaying);

  if (isAudible && clearAudibleTimer(tabId)) {
    logInfo(`[background]: Tab ${tabId} resumed audio in UPDATE_RPC, timer cancelled`, { tabId, hostname: tab.url ? new URL(tab.url).hostname : null, tabUrl: tab.url });
  }

  // Check if it was on the map before setting
  const isAlreadyTracked = state.activeTabMap.has(tabId);

  const payload = {
    ...req.data,
    isAudioPlaying: isPlaying,
    lastKey: `${title}|${artist}`,
    lastUpdated: now,
    progress,
    parserId,
  };

  // If it hasn't entered the map yet and is not being played, reject it
  if (!isPlaying && !isAlreadyTracked) {
    logInfo(`[background]: Tab ${tabId} UPDATE_RPC: not audible, not playing, not in map, rejecting`, {
      tabId,
      hostname: tab.url ? new URL(tab.url).hostname : null,
      tabUrl: tab.url,
    });
    state.activeTabMap.set(tabId, payload);
    return { ok: false, waiting: true };
  }

  // 2) Update state
  state.activeTabMap.set(tabId, payload);

  // It's not being played, but if it's already on the map, keep the RPC
  if (!isPlaying) {
    logInfo(`[background]: Tab ${tabId} UPDATE_RPC: not playing but already tracked, keeping RPC`, {
      tabId,
      hostname: tab.url ? new URL(tab.url).hostname : null,
      tabUrl: tab.url,
    });
    return { ok: true };
  }

  // 3) Add History
  if (req.data.title !== "_Unknown Title_" && req.data.artist !== "_Unknown Artist_" && req.data.artist !== "-1" && !req.data.category?.includes("other")) {
    scheduleHistoryAdd(tabId, {
      title: req.data.title,
      artist: req.data.artist,
      image: req.data.image,
      source: req.data.source || "",
      link: req.data.link || req.data.songUrl || "",
      mode: req.data.mode || "listen",
    });
  }

  // 4) RPC update
  scheduleRpcUpdate(req.data, tabId);
  return { ok: true, mode: state.webOnlyMode ? "web-only" : "default" };
};

const handleGetRpcPort = async () => {
  return { ok: true, port: state.serverPort || 3000 };
};

const handleUpdateRpcPort = async (req) => {
  try {
    const response = await serverPost("/update-port", req.data);

    return { ok: true, port: req.data.port };
  } catch (err) {
    logError("[background:handleUpdateRpcPort]: Update port error:", err);
    return { ok: false, error: err.message };
  }
};

const handleUpdatediscordWebPort = async (req) => {
  try {
    const response = await serverPost("/update-web-bridge-port", req.data);

    return { ok: true, port: req.data.port };
  } catch (err) {
    logError("[background:handleUpdateDiscordWebPort]: Update web bridge port error:", err);
    return { ok: false, error: err.message };
  }
};

const handleIsTabAudible = async (sender) => {
  try {
    const tab = await getSenderTab(sender);
    return { audible: tab?.audible ?? false };
  } catch {
    return { audible: false };
  }
};

const handleClearRpc = async (sender) => {
  // Custom status owns Discord RPC - tab clears must not reset it
  if (state.customStatusEnabled) {
    return { ok: true, suppressed: true };
  }

  const tab = await getSenderTab(sender);
  if (!tab) {
    logInfo("[background]: No tab info from sender, skipping");
    return { ok: false, error: "No tab info" };
  }

  // The opener of a tracked tab does not own the activity, so it must not clear it.
  if (openedTabIsSuppressedSource(tab.id)) {
    return { ok: true, suppressed: true };
  }

  if (state.webOnlyMode) {
    try {
      await sendToWebOnlyBridge({ activity: null });
      state.activeTabMap.delete(tab.id);
      return { ok: true, mode: "web-only" };
    } catch (err) {
      logError("[background:handleClearRpc] web-only error:", err);
      return { ok: false, error: err.message };
    }
  }

  await clearRpcForTab(tab.id, "CLEAR_RPC triggered");
  return { ok: true };
};

const handleHistoryBlock = async (sender, req) => {
  const tab = await getSenderTab(sender);
  if (!tab) {
    return { ok: false, error: "No tab info" };
  }
  const tabId = tab.id;
  const blocked = Boolean(req.blocked);
  const reason = typeof req.reason === "string" ? req.reason : null;
  if (blocked) {
    state.historyBlockMap.set(tabId, { blocked: true, reason, since: Date.now() });
  } else {
    state.historyBlockMap.delete(tabId);
  }
  return { ok: true };
};

const handleIsRpcConnected = async () => {
  const mode = state.webOnlyMode ? "web-only" : "default";

  try {
    if (state.webOnlyMode) {
      const discordTabs = await getDiscordTabs();

      if (!discordTabs.length) {
        return {
          ok: false,
          reason: "No Discord tab found",
          discordTabExists: false,
          mode,
        };
      }

      return {
        ok: true,
        discordTabExists: true,
        mode,
      };
    }

    const res = await fetchWithTimeout(`http://localhost:${state.serverPort}/health`, {}, CONFIG.requestTimeout);

    if (!res) {
      return {
        ok: false,
        reason: "No response from RPC server",
        mode,
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        reason: `HTTP ${res.status}`,
        mode,
      };
    }

    const data = await res.json();

    return {
      ok: !!data.rpcConnected,
      mode,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err.message || "Unknown error",
      mode,
    };
  }
};

const handleIsHostnameMatch = async (sender) => {
  const noTabError = { ok: false, error: { code: 0, message: "No tab info" } };

  const tab = await getSenderTab(sender);
  if (!tab?.id) return noTabError;

  let tabInfo;
  try {
    tabInfo = await browser.tabs.get(tab.id);
  } catch {
    return noTabError;
  }

  if (!tabInfo?.url) return noTabError;

  let url;
  try {
    url = new URL(tabInfo.url);
  } catch {
    return noTabError;
  }

  // Allowed Domain Control
  // Tabs opened by a tracked click run the userscript that opened them, so they are allowed
  // without a matching parser entry.
  const redirectScriptId = openedTabScriptId(tab.id);
  const allowed = redirectScriptId
    ? { ok: true, match: `[isAllowedDomain]: Redirect tab (parser: ${redirectScriptId})` }
    : await isAllowedDomain(url.hostname, url.pathname);
  if (!allowed.ok) {
    return { ok: false, match: allowed.match, error: allowed.error };
  }

  // Audible Control
  const { activeTabMap } = state;
  if (activeTabMap.size > 0 && !activeTabMap.has(tab.id)) {
    for (const [activeTabId, tabData] of activeTabMap) {
      if (!tabData.isAudioPlaying) continue;
      if (openedTabIsSuppressedSource(activeTabId)) continue;

      try {
        const activeTab = await browser.tabs.get(activeTabId);
        const pingRes = await safePingTab(activeTabId).catch(() => null);
        const isActuallyPlaying = activeTab.audible || pingRes?.isPlaying === true;

        if (isActuallyPlaying) {
          const source = tabData.source ? ` | ${tabData.source}` : "";
          return {
            ok: false,
            error: {
              code: 1,
              message: `⏸️ Another tab (${activeTabId}${source}) is currently playing audio.`,
            },
          };
        }

        logInfo(`[background]: Tab ${activeTabId} in map but not audible, updating state`);
        tabData.isAudioPlaying = false;
        activeTabMap.set(activeTabId, tabData);
      } catch {
        logInfo(`[background]: Tab ${activeTabId} not found, removing from map`);
        activeTabMap.delete(activeTabId);
      }
    }
  }

  return { ok: true, match: allowed.match };
};

const syncPauseBadge = async (paused) => {
  try {
    if (paused) {
      await browser.action.setBadgeBackgroundColor({ color: "#782020" });
      await browser.action.setBadgeText({ text: "II" });
    } else {
      await browser.action.setBadgeText({ text: "" });
    }
  } catch (err) {
    logError("[background:badge]: Failed to sync RPC pause badge:", err);
  }
};

// Main Setup Function
const setupListeners = () => {
  const alarmsApi = (typeof chrome !== "undefined" && chrome.alarms) || browser?.alarms;
  if (alarmsApi?.onAlarm) {
    alarmsApi.onAlarm.addListener((alarm) => {
      storeService.onAlarm(alarm);
      return teOnTranslationLocalesAlarm(alarm);
    });
  }

  browser.runtime.onMessage.addListener(async (req, sender) => {
    try {
      if (req.type === "MEMO_SET") return memoSet(sender, req);
      if (req.type === "MEMO_GET") return memoGet(sender, req);
      if (req.type === "REFRESH_LOCALES") {
        try {
          await teRefreshTranslationLocales();
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err.message };
        }
      }
      if (req.type === "REQUEST_FRESH_PARSER_LIST") {
        await loadParserListOnce(req.force);
        return { ok: true, data: state.parserList || [] };
      }
      if (req.type === "ACCESS_WINDOW") {
        try {
          const { path, callFunction, args } = req.payload;

          const results = await browser.scripting.executeScript({
            target: { tabId: sender.tab.id },
            world: "MAIN",
            func: (targetPath, shouldCallStr, fnArgs) => {
              function safeSerialize(obj, maxDepth = 3, currentDepth = 0, seen = new WeakSet()) {
                if (currentDepth >= maxDepth) return "[Max Depth]";
                if (obj === null) return null;
                if (obj === undefined) return undefined;

                const type = typeof obj;
                if (type === "string" || type === "number" || type === "boolean") return obj;
                if (type === "function") return `[Function: ${obj.name || "anonymous"}]`;

                if (seen.has(obj)) return "[Circular]";
                seen.add(obj);

                if (Array.isArray(obj)) {
                  return obj.slice(0, 100).map((item) => safeSerialize(item, maxDepth, currentDepth + 1, seen));
                }

                if (typeof obj === "object") {
                  const result = {};
                  const keys = Object.keys(obj).slice(0, 100);
                  for (const key of keys) {
                    try {
                      result[key] = safeSerialize(obj[key], maxDepth, currentDepth + 1, seen);
                    } catch (e) {
                      result[key] = `[Error: ${e.message}]`;
                    }
                  }
                  return result;
                }
                return obj;
              }

              try {
                const parts = targetPath.split(".");
                let current = window;
                let parent = window;

                for (let i = 0; i < parts.length; i++) {
                  parent = current;
                  current = current[parts[i]];

                  if (current === undefined || current === null) {
                    return { ok: false, __error: `'${parts.slice(0, i + 1).join(".")}' is ${current}` };
                  }
                }

                const isFunction = typeof current === "function";
                let shouldCall = false;
                if (shouldCallStr === "auto") {
                  shouldCall = isFunction;
                } else if (shouldCallStr === "true") {
                  shouldCall = true;
                }

                if (shouldCall) {
                  if (!isFunction) {
                    return { ok: false, __error: `'${targetPath}' is not a function` };
                  }
                  const returnValue = current.apply(parent, fnArgs);
                  return safeSerialize(returnValue);
                }

                return safeSerialize(current);
              } catch (e) {
                return { ok: false, __error: e.message };
              }
            },
            args: [path, callFunction === undefined ? "auto" : callFunction ? "true" : "false", args || []],
          });

          return results?.[0]?.result ?? { ok: false, error: "No script result" };
        } catch (err) {
          return { ok: false, __error: err.message };
        }
      }

      if (req.type === "INJECT_BRIDGE") {
        const tabId = sender.tab?.id;
        const tabUrl = sender.tab?.url;
        if (!Number.isInteger(tabId) || !tabUrl || /^(chrome|about|chrome-extension|moz-extension):/i.test(tabUrl)) {
          logInfo("[background:INJECT_BRIDGE]: Skipping injection for unsupported tab", { tabId, tabUrl });
          return true;
        }
        const injection = browser.scripting.executeScript({
          target: { tabId },
          func: (webPort, isExtensionOnlyMode) => {
            if (window._RPC_BRIDGE_LOADED_) return;
            window._RPC_BRIDGE_LOADED_ = true;

            const DEBUG = false;
            const PREFIX = "[Web Presence - RPC Bridge]";
            const SOCKET_ID = "web-presence";
            const BRIDGE_URL = `ws://127.0.0.1:${webPort || 1337}`;
            const RETRY_DELAYS = [1000, 2000, 5000, 10000];

            window.__WP_RPC_DEBUG__ = window.__WP_RPC_DEBUG__ || {};

            const isDebug = () => DEBUG || window.__WP_RPC_DEBUG__?.enabled === true;
            const dbg = (...a) => isDebug() && console.log(PREFIX, "[debug]", ...a);

            let Dispatcher = null;
            let lookupAsset = null;
            let lookupApp = null;
            let cachedRequire = null;
            let ws = null;
            let retryCount = 0;
            let retryTimer = null;
            const apps = {};
            const assetCache = {};

            // Webpack Helpers
            const getWebpackRequire = () => {
              if (cachedRequire) return cachedRequire;

              let chunkKey = "webpackChunkdiscord_app";
              if (!Array.isArray(window[chunkKey])) {
                chunkKey = Object.keys(window).find((k) => k.startsWith("webpackChunk") && Array.isArray(window[k]));
                dbg("Using alternative webpack chunk key:", chunkKey);
              }
              if (!chunkKey) {
                console.warn(PREFIX, "webpackChunk global not found");
                return null;
              }

              let found = null;
              try {
                window[chunkKey].push([
                  [Symbol()],
                  {},
                  (req) => {
                    if (req && !found) found = req;
                  },
                ]);
                window[chunkKey].pop();
              } catch (err) {
                console.warn(PREFIX, "Failed to obtain webpack require:", err);
                return null;
              }

              if (found) {
                cachedRequire = found;
                dbg(`webpack require OK | modules: ${Object.keys(found.m || {}).length} | cache: ${Object.keys(found.c || {}).length}`);
              }
              return found;
            };

            const srcOf = (wpRequire, id) => {
              try {
                return wpRequire.m[id]?.toString?.() || "";
              } catch {
                return "";
              }
            };

            const safeRequire = (wpRequire, id) => {
              try {
                return wpRequire(id);
              } catch {
                return undefined;
              }
            };

            // The module itself + its exports (one level deep)
            const candidatesOf = (mod) => {
              const out = [];
              if (!mod || (typeof mod !== "object" && typeof mod !== "function")) return out;
              out.push(mod);
              try {
                for (const key of Reflect.ownKeys(mod)) {
                  try {
                    const v = mod[key];
                    if (v && (typeof v === "object" || typeof v === "function")) out.push(v);
                  } catch {}
                }
              } catch {}
              return out;
            };

            // Extracts all `x(12345)`-style import IDs from a module source (independent of minified names)
            const importedIds = (src) => {
              const ids = new Set();
              for (const m of src.matchAll(/\b[\w$]{1,3}\((\d{2,8})\)/g)) ids.add(m[1]);
              return [...ids];
            };

            // Dispatcher (matched by API shape)
            const BASE_API = ["dispatch", "subscribe", "unsubscribe"];
            const EXTRA_API = [
              "addInterceptor",
              "wait",
              "flushWaitQueue",
              "isDispatching",
              "register",
              "addDependencies",
              "dispatchForStoreChange",
              "dispatchForStoreTest",
            ];

            const isDispatcher = (v) => {
              if (!v || typeof v !== "object") return false;
              try {
                if (!BASE_API.every((k) => typeof v[k] === "function")) return false;
                const extra = EXTRA_API.filter((k) => k in v).length;
                return extra >= 2;
              } catch {
                return false;
              }
            };

            const findInExports = (mod, classes = []) => {
              for (const c of candidatesOf(mod)) {
                if (isDispatcher(c)) return c;
                if (classes.length && typeof c === "object") {
                  for (const K of classes) {
                    try {
                      if (c instanceof K) return c;
                    } catch {}
                  }
                }
              }
              return null;
            };

            function findDispatcher(wpRequire) {
              // 1) Scan the module cache
              for (const id in wpRequire.c) {
                const found = findInExports(wpRequire.c[id]?.exports);
                if (found) {
                  dbg(`Dispatcher found: cache[${id}]`);
                  return found;
                }
              }
              dbg("Method 1 (cache scan) failed");

              // 2) Find the Dispatcher CLASS by its API, then look for an instance in the modules that import it
              const classes = [];
              const classModIds = [];
              for (const id in wpRequire.m) {
                const src = srcOf(wpRequire, id);
                if (!src || !BASE_API.every((k) => src.includes(k)) || !src.includes("addInterceptor")) continue;
                classModIds.push(id);
                const mod = safeRequire(wpRequire, id);
                for (const c of candidatesOf(mod)) {
                  if (typeof c === "function" && c.prototype && BASE_API.every((k) => typeof c.prototype[k] === "function")) classes.push(c);
                  if (isDispatcher(c)) {
                    dbg(`Dispatcher found: class module [${id}]`);
                    return c;
                  }
                }
              }
              dbg("Class modules:", classModIds, "| class count:", classes.length);

              if (classes.length) {
                // 2a) instanceof check on already loaded modules
                for (const id in wpRequire.c) {
                  const found = findInExports(wpRequire.c[id]?.exports, classes);
                  if (found) {
                    dbg(`Dispatcher found: instanceof in cache[${id}]`);
                    return found;
                  }
                }
                // 2b) Load the modules that import the class module
                const importerRe = classModIds.map((id) => new RegExp(`\\b[\\w$]{1,3}\\(${id}\\)`));
                for (const id in wpRequire.m) {
                  const src = srcOf(wpRequire, id);
                  if (!src || !importerRe.some((re) => re.test(src))) continue;
                  const found = findInExports(safeRequire(wpRequire, id), classes);
                  if (found) {
                    dbg(`Dispatcher found: module[${id}] importing the class`);
                    return found;
                  }
                }
              }
              dbg("Method 2 (class + importer) failed");

              // 3) Try every module imported by modules that reference LOCAL_ACTIVITY_UPDATE
              for (const id in wpRequire.m) {
                const src = srcOf(wpRequire, id);
                if (!src.includes("LOCAL_ACTIVITY_UPDATE")) continue;
                for (const impId of importedIds(src)) {
                  const found = findInExports(safeRequire(wpRequire, impId), classes);
                  if (found) {
                    dbg(`Dispatcher found: module[${id}] -> imported module[${impId}]`);
                    return found;
                  }
                }
              }
              dbg("Method 3 (import analysis) failed");

              // 4) Last resort: load every module
              for (const id in wpRequire.m) {
                const found = findInExports(safeRequire(wpRequire, id), classes);
                if (found) {
                  dbg(`Dispatcher found: full scan module[${id}]`);
                  return found;
                }
              }

              return null;
            }

            // Asset / App lookup (internal function, REST fallback otherwise)
            const findFunctionBySource = (wpRequire, needles, extraCheck) => {
              const tryMod = (mod) => {
                for (const c of candidatesOf(mod)) {
                  if (typeof c !== "function") continue;
                  let s;
                  try {
                    s = c.toString();
                  } catch {
                    continue;
                  }
                  if (needles.every((n) => s.includes(n)) && (!extraCheck || extraCheck(c))) return c;
                }
                return null;
              };

              for (const id in wpRequire.c) {
                const f = tryMod(wpRequire.c[id]?.exports);
                if (f) return f;
              }
              for (const id in wpRequire.m) {
                if (!needles.some((n) => srcOf(wpRequire, id).includes(n))) continue;
                const f = tryMod(safeRequire(wpRequire, id));
                if (f) return f;
              }
              return null;
            };

            const restAssetLookup = async (appId, name) => {
              if (!name) return name;
              if (/^(mp:|https?:)/.test(name)) return name;
              try {
                if (!assetCache[appId]) {
                  const res = await fetch(`/api/v9/oauth2/applications/${appId}/assets`);
                  assetCache[appId] = res.ok ? await res.json() : [];
                }
                const hit = assetCache[appId].find((a) => a.name === name || a.id === name);
                return hit ? hit.id : name;
              } catch {
                return name;
              }
            };

            const restAppLookup = async (appId) => {
              try {
                const res = await fetch(`/api/v9/applications/${appId}/rpc`);
                return res.ok ? await res.json() : null;
              } catch {
                return null;
              }
            };

            function runDiagnostics(wpRequire) {
              try {
                const list = (needle, limit = 15) => {
                  const ids = [];
                  for (const id in wpRequire.m) {
                    if (srcOf(wpRequire, id).includes(needle)) {
                      ids.push(id);
                      if (ids.length >= limit) break;
                    }
                  }
                  return ids;
                };
                const info = {
                  moduleCount: Object.keys(wpRequire.m || {}).length,
                  cacheCount: Object.keys(wpRequire.c || {}).length,
                  addInterceptor: list("addInterceptor"),
                  LOCAL_ACTIVITY_UPDATE: list("LOCAL_ACTIVITY_UPDATE"),
                  assetFetch: list("APPLICATION_ASSETS_FETCH_SUCCESS"),
                  invalidOrigin: list("Invalid Origin"),
                };
                window.__WP_RPC_DEBUG__.diagnostics = info;
                console.warn(PREFIX, "DIAGNOSTICS (window.__WP_RPC_DEBUG__.diagnostics):", info);

                const id = info.LOCAL_ACTIVITY_UPDATE[0];
                if (id) {
                  const src = srcOf(wpRequire, id);
                  const i = src.indexOf("LOCAL_ACTIVITY_UPDATE");
                  window.__WP_RPC_DEBUG__.snippet = { id, code: src.slice(Math.max(0, i - 400), i + 400) };
                  console.warn(PREFIX, `module[${id}] code around LOCAL_ACTIVITY_UPDATE:\n`, window.__WP_RPC_DEBUG__.snippet.code);
                }
              } catch (err) {
                console.error(PREFIX, "Diagnostics error:", err);
              }
            }

            // Discord Internals
            function initDiscordInternals() {
              if (Dispatcher && lookupAsset && lookupApp) return true;

              const wpRequire = getWebpackRequire();
              if (!wpRequire) return false;

              if (!Dispatcher) {
                Dispatcher = findDispatcher(wpRequire);
                window.__WP_RPC_DEBUG__.Dispatcher = Dispatcher;
              }

              if (!lookupAsset) {
                const fn = findFunctionBySource(wpRequire, ["APPLICATION_ASSETS_FETCH_SUCCESS"]);
                if (fn) {
                  lookupAsset = async (appId, name) => {
                    try {
                      const result = await fn(appId, [name]);
                      const v = Array.isArray(result) ? result[0] : result;
                      return v || (await restAssetLookup(appId, name));
                    } catch {
                      return restAssetLookup(appId, name);
                    }
                  };
                  dbg("lookupAsset: internal function");
                } else {
                  lookupAsset = restAssetLookup;
                  dbg("lookupAsset: REST fallback");
                }
              }

              if (!lookupApp) {
                const fn = findFunctionBySource(wpRequire, ["Invalid Origin", "coverImage"]);
                if (fn) {
                  lookupApp = async (appId) => {
                    try {
                      const socket = {};
                      await fn(socket, appId);
                      return socket.application || socket;
                    } catch {
                      return restAppLookup(appId);
                    }
                  };
                  dbg("lookupApp: internal function");
                } else {
                  lookupApp = restAppLookup;
                  dbg("lookupApp: REST fallback");
                }
              }

              if (!Dispatcher) {
                console.warn(PREFIX, "Dispatcher not found");
                if (isDebug()) runDiagnostics(wpRequire);
                return false;
              }

              dbg("Internals initialized.");
              return true;
            }

            // Activity Dispatch
            async function handleMessage(msg) {
              try {
                if (!Dispatcher || !lookupAsset || !lookupApp) {
                  if (!initDiscordInternals()) throw new Error("Discord internals not ready");
                }

                if (!msg.activity) {
                  Dispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", activity: null, socketId: SOCKET_ID });
                  return;
                }

                const appId = msg.activity.application_id;

                if (msg.activity.assets) {
                  const a = msg.activity.assets;
                  if (a.large_image) a.large_image = await lookupAsset(appId, a.large_image);
                  if (a.small_image) a.small_image = await lookupAsset(appId, a.small_image);
                }

                if (appId) {
                  if (!apps[appId]) apps[appId] = await lookupApp(appId);
                  const app = apps[appId];
                  if (!msg.activity.name && app?.name) msg.activity.name = app.name;
                }

                dbg("Dispatch payload:", msg.activity);
                Dispatcher.dispatch({
                  type: "LOCAL_ACTIVITY_UPDATE",
                  activity: msg.activity,
                  socketId: SOCKET_ID,
                });

                dbg("Dispatch OK.");
              } catch (err) {
                console.error(PREFIX, "Failed to handle message:", err);
              }
            }

            function clearActivity() {
              if (!Dispatcher) return;
              try {
                Dispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", activity: null, socketId: SOCKET_ID });
              } catch (err) {
                console.error(PREFIX, "Failed to clear activity:", err);
              }
            }

            // WebSocket
            function getRetryDelay() {
              return RETRY_DELAYS[Math.min(retryCount, RETRY_DELAYS.length - 1)];
            }

            function scheduleRetry() {
              retryTimer = setTimeout(() => {
                retryTimer = null;
                connect();
              }, getRetryDelay());
            }

            function connect() {
              if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;

              ws = new WebSocket(BRIDGE_URL);

              ws.onopen = () => {
                ws.send(JSON.stringify({ type: "INIT_BRIDGE", origin: location.origin }));
                retryCount = 0;
                initDiscordInternals();
              };

              ws.onmessage = async (x) => {
                try {
                  await handleMessage(JSON.parse(x.data));
                } catch (err) {
                  console.error(PREFIX, "Failed to parse/handle message:", err);
                }
              };

              ws.onerror = () => {};

              ws.onclose = () => {
                clearActivity();
                retryCount++;
                scheduleRetry();
              };
            }

            if (isExtensionOnlyMode) {
              window.addEventListener("message", async (event) => {
                if (event.origin !== location.origin) return;
                if (event.data?.type !== "WEB_PRESENCE_UPDATE") return;
                await handleMessage(event.data.detail);
              });
              initDiscordInternals();
            } else {
              connect();
            }

            window.addEventListener("beforeunload", clearActivity);
          },
          args: [state.discordWebPort, state.webOnlyMode],
          world: "MAIN",
        });
        injection.catch((err) => logError("[background:INJECT_BRIDGE]: Injection failed:", err.message, { tabId, tabUrl }));
      }

      if (req.type === "GET_TAB_ID") {
        return { ok: true, tabId: sender.tab?.id };
      }

      // Handle action-based requests
      if (req.action) {
        let result;
        switch (req.action) {
          case "listUserScripts":
            result = await handleListUserScripts(req);
            break;
          case "saveUserScript":
            result = await handleSaveUserScript(req);
            break;
          case "deleteUserScript":
            result = await handleDeleteUserScript(req);
            break;
          case "registerUserScript":
            result = await handleRegisterUserScript(req);
            break;
          case "unregisterUserScript":
            result = await handleUnregisterUserScript(req);
            break;
          case "toggleUserScript":
            result = await handleToggleUserScript(req);
            break;
          case "addToHistory":
            result = await handleAddToHistory(req);
            break;
          case "loadHistory":
            result = await handleLoadHistory();
            break;
          case "saveHistory":
            result = await handleSaveHistory(req);
            break;
          case "filterHistoryReplace":
            result = await handleFilterHistoryReplace(req);
            break;
          case "addHistoryToServer":
            result = await handleAddHistoryToServer();
            break;
          case "syncHistory":
            result = await handleSyncHistory();
            break;
          case "syncDeleteToServer":
            result = await handleSyncDeleteToServer(req);
            break;
          case "getActivityInfo":
            result = await handleGetActivityInfo();
            break;
          case "store_listRepos":
            result = await handleStoreListRepos();
            break;
          case "store_addRepo":
            result = await handleStoreAddRepo(req);
            break;
          case "store_removeRepo":
            result = await handleStoreRemoveRepo(req);
            break;
          case "store_checkUpdates":
            result = await handleStoreCheckUpdates();
            break;
          case "store_checkRepoUpdates":
            result = await handleStoreCheckRepoUpdates(req);
            break;
          case "store_installScript":
            result = await handleStoreInstallScript(req);
            break;
          case "store_updateScript":
            result = await handleStoreUpdateScript(req);
            break;
          case "store_batchUpdate":
            result = await handleStoreBatchUpdate(req);
            break;
          case "store_getScriptStatus":
            result = await handleStoreGetScriptStatus(req);
            break;
          case "store_removeScript":
            result = await handleStoreRemoveScript(req);
            break;
          case "lastfm_authStart":
            result = await handleLastFmAuthStart();
            break;
          case "lastfm_authPoll":
            result = await handleLastFmAuthPoll();
            break;
          case "lastfm_authCancel":
            result = handleLastFmAuthCancel();
            break;
          case "lastfm_checkSession":
            result = await handleLastFmCheckSession();
            break;
          case "debug_log": {
            if (typeof debugLog === "function") {
              const { level = "info", source = "unknown", args = [], tabId, tabUrl, hostname, parserId } = req;
              // Authoritative sender context; caller-supplied metadata is only a fallback
              // and is treated as untrusted input.
              const senderTabId = sender?.tab?.id;
              const senderUrl = sender?.tab?.url || sender?.url;
              let senderHostname = null;
              if (senderUrl) {
                try {
                  senderHostname = new URL(senderUrl).hostname;
                } catch {}
              }
              const trackedParserId = senderTabId != null ? state.activeTabMap.get(senderTabId)?.parserId : null;
              const meta = {
                tabId: senderTabId != null ? senderTabId : tabId != null ? tabId : null,
                tabUrl: senderUrl != null ? senderUrl : tabUrl != null ? tabUrl : null,
                hostname: senderHostname != null ? senderHostname : hostname != null ? hostname : null,
                parserId: parserId ?? trackedParserId ?? null,
              };
              debugLog(level, source, args, meta);
            }
            result = { ok: true };
            break;
          }
          case "debug_read_logs": {
            result = {
              ok: true,
              entries: await debugLogReadAll({
                tabId: req.tabId,
                hostname: req.hostname,
                parserId: req.parserId,
              }),
            };
            break;
          }
          case "debug_clear_logs": {
            await debugLogClear();
            result = { ok: true };
            break;
          }
          case "APPEND_MEMORY_LOGS": {
            if (req.payload && Array.isArray(req.payload)) {
              if (!state._memoryLogs) {
                state._memoryLogs = [];
              }
              // Enrich each entry with authoritative sender context when the
              // entry does not already carry it.
              const senderTabId = sender?.tab?.id;
              const senderUrl = sender?.tab?.url || sender?.url;
              let senderHostname = null;
              if (senderUrl) {
                try {
                  senderHostname = new URL(senderUrl).hostname;
                } catch {}
              }
              const enriched = req.payload.map((entry) => ({
                ...entry,
                tabId: entry.tabId != null ? entry.tabId : senderTabId != null ? senderTabId : null,
                hostname: entry.hostname != null ? entry.hostname : senderHostname != null ? senderHostname : null,
                tabUrl: entry.tabUrl != null ? entry.tabUrl : senderUrl != null ? senderUrl : null,
                parserId: entry.parserId != null ? entry.parserId : senderTabId != null ? (state.activeTabMap.get(senderTabId)?.parserId ?? null) : null,
              }));
              state._memoryLogs.push(...enriched);

              if (state._memoryLogs.length > 1000) {
                state._memoryLogs = state._memoryLogs.slice(-1000);
              }
              try {
                browser.runtime
                  .sendMessage({
                    action: "MEMORY_LOGS_UPDATED",
                    newEntries: enriched,
                  })
                  .catch(() => {});
              } catch (e) {}

              result = { ok: true };
            } else {
              result = { ok: false, error: "Invalid payload" };
            }
            break;
          }

          case "debug_read_memory_logs": {
            const entries = state._memoryLogs || [];
            const filtered = entries.filter((entry) => {
              if (req.tabId != null && entry.tabId !== req.tabId) return false;
              if (req.hostname != null && entry.hostname !== req.hostname) return false;
              if (req.parserId != null && entry.parserId !== req.parserId) return false;
              return true;
            });
            result = { ok: true, entries: filtered };
            break;
          }

          case "debug_clear_memory_logs": {
            if (state._memoryLogs) state._memoryLogs.length = 0;
            result = { ok: true };
            break;
          }
          default:
            result = { ok: false, error: "Unknown action" };
        }
        return result;
      }

      // Handle type-based requests
      if (req.type) {
        let result;
        switch (req.type) {
          case "UPDATE_RPC":
            result = await handleUpdateRpc(req, sender);
            break;
          case "CLEAR_RPC":
            result = await handleClearRpc(sender);
            break;
          case "HISTORY_BLOCK":
            result = await handleHistoryBlock(sender, req);
            break;
          case "IS_RPC_CONNECTED":
            result = await handleIsRpcConnected();
            break;
          case "IS_HOSTNAME_MATCH":
            result = await handleIsHostnameMatch(sender);
            break;
          case "USER_SCRIPT_ALSO_REGISTER_TABS":
            result = openedTabArm(sender, req);
            break;
          case "USER_SCRIPT_OPENER_DATA_REQUEST": {
            const tabId = sender?.tab?.id;
            const scriptId = typeof req.scriptId === "string" ? req.scriptId : null;
            const sourceTabId = typeof tabId === "number" && scriptId ? openedTabSourceTabId(tabId) : null;
            // Only the tab opened by this script may read the opener's activity.
            if (sourceTabId === null || openedTabScriptId(tabId) !== scriptId) {
              result = { ok: false, data: null };
              break;
            }
            const data = await safePingTab(sourceTabId);
            result = { ok: true, data: data || null };
            break;
          }
          case "GET_RPC_PORT":
            result = await handleGetRpcPort();
            break;
          case "UPDATE_RPC_PORT":
            result = await handleUpdateRpcPort(req);
            break;
          case "UPDATE_WEB_BRIDGE_PORT":
            result = await handleUpdatediscordWebPort(req);
            break;
          case "IS_TAB_AUDIBLE":
            result = await handleIsTabAudible(sender);
            break;
          case "IS_PARSER_READY": {
            const tab = await getSenderTab(sender);
            if (!tab?.id) {
              result = { ready: false };
              break;
            }
            try {
              const res = await browser.tabs.sendMessage(tab.id, { type: "IS_PARSER_READY" }, { frameId: 0 });
              result = { ready: !!res?.ready };
            } catch {
              result = { ready: false };
            }
            break;
          }
          default:
            result = { ok: false, error: "Unknown message type" };
        }
        return result;
      }
      // If neither action nor type is present
      if (!req.type && !req.action) {
        return { ok: false, error: "No action or type specified" };
      }
    } catch (err) {
      logError("[background]: Unified message handler error:", err);
      return { ok: false, error: err.message };
    }
    return true;
  });

  // update the local storage when the data changes
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;

    // Custom Status
    if (Object.keys(changes).some((key) => key.startsWith("customStatus"))) {
      (async () => {
        await loadCustomStatusState();
        if (state.customStatusEnabled) {
          startCustomStatusInterval();
          scheduleCustomStatusSend();
        } else {
          await clearCustomStatus();
        }
      })().catch((err) => logError("[background:customStatusStorage]: Reacting to custom status storage change failed:", err));
    }

    // Last.fm
    if (Object.keys(changes).some((key) => key.startsWith("lastFm"))) {
      loadLastFmState().catch((err) => logError("[background:lastFmStorage]: Reacting to Last.fm storage change failed:", err));
    }

    for (const [key, change] of Object.entries(changes)) {
      if (key === "rpcPaused") {
        state.rpcPaused = change.newValue === true;
        syncPauseRPCUi(state.rpcPaused).catch((err) => logError("[background:storage]: Failed to sync rpc pause menu:", err));
        syncPauseBadge(state.rpcPaused);
        if (state.rpcPaused) {
          clearAllRpcActivity().catch((err) => logError("[background:storage]: Failed to clear activity on rpc pause:", err));
        }
      }

      if (key === "historyRecordingEnabled") {
        state.historyRecordingEnabled = change.newValue !== false;
      }

      if (key === "webOnlyMode") {
        state.webOnlyMode = change.newValue === true;
      }

      // Update the priority order and re-evaluate the active tab quickly so a priority site takes over
      if (key === "activityPriority") {
        state.activityPriority = Array.isArray(change.newValue) ? change.newValue.filter((id) => typeof id === "string") : [];
        state.lastLoopTime = 0;
        if (state.mainLoopTimer) clearTimeout(state.mainLoopTimer);
        setTimeout(mainLoop, 0);
      }

      // Update enabled state directly; the debounced loadParserList() syncs the rest.
      if (key === "parserEnabledState") {
        const enabledState = change.newValue || {};

        for (const parser of state.parserList) {
          const enableKey = `enable_${parser.id}`;
          if (Object.hasOwn(enabledState, enableKey)) {
            parser.isEnabled = enabledState[enableKey] !== false;
          }
        }
      }
      // If the parser list or settings have changed, reload
      if (
        key === "parserList" ||
        key === "userParserSelectors" ||
        key === "userScriptsList" ||
        key === "parserSettings" ||
        key === "parserEnabledState" ||
        key === "statusDisplayType" ||
        key === GLOBAL_ACTIVITY_SETTINGS_KEY ||
        key === GLOBAL_SETTINGS_OPTOUT_KEY
      ) {
        if (state.parserReloadDebounce) {
          clearTimeout(state.parserReloadDebounce);
        }

        state.parserReloadDebounce = setTimeout(() => {
          parserListMutex(async () => {
            logInfo("[background:storageChanged]: Parser list change detected, reloaded parser list. Triggered by change in key:", key);
            state.parserListLoaded = false;
            await loadParserList();
          }).catch((err) => logError("[background:parserListMutex]:", err));
        }, 200);
      }
    }
  });

  // onRemoved
  browser.tabs.onRemoved.addListener(async (tabId) => {
    if (typeof tabId !== "number" || tabId <= 0) return;

    // Clear memo
    memoStore.delete(tabId);

    // Cancel pending network operations
    abortPendingFetch(tabId);

    // Clear RPC
    await clearRpcForTab(tabId, "tab removed").catch((err) => logError("[background:clearRpcForTab]: ", err));

    // Clear URL Cache
    state.tabUrlMap.delete(tabId);

    // Clear KeepAlive
    keepAlivePorts.delete(tabId);
    stopLock(tabId);

    // Clear iframe registry
    tabFrames.delete(tabId);
  });

  // onUpdated
  browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    // Clear memo when the tab navigates to another host
    if (changeInfo.url) {
      const memoEntry = memoStore.get(tabId);
      if (memoEntry && memoEntry.host !== memoHostOf(changeInfo.url)) memoStore.delete(tabId);
    }

    // Clear iframe registry
    if (changeInfo.status === "loading" && changeInfo.url) {
      tabFrames.delete(tabId);
    }

    const tabState = state.activeTabMap.get(tabId);
    if (!tabState) return;

    const oldUrl = state.tabUrlMap.get(tabId);
    const newUrl = changeInfo.url || oldUrl;

    try {
      // 1) Tab muted check
      if (changeInfo.mutedInfo?.muted === true) {
        const pingRes = await safePingTab(tabId).catch(() => null);
        if (!pingRes?.isPlaying) {
          logInfo(`[background]: Tab ${tabId} muted and not playing, clearing RPC`, { tabId });
          clearAudibleTimer(tabId);
          await clearRpcForTab(tabId, "tab muted").catch((err) => logError("[background:clearRpcForTab]:", err));
          state.tabUrlMap.delete(tabId);
          return;
        }
        logInfo(`[background]: Tab ${tabId} muted but isPlaying is true, keeping RPC`, { tabId });
      }

      // 2) Domain change control
      let shouldClearImmediately = false;

      if (changeInfo.url && oldUrl) {
        try {
          const oldHost = new URL(oldUrl).host;
          const newHost = new URL(changeInfo.url).host;

          if (oldHost !== newHost) {
            shouldClearImmediately = true;
            logInfo(`[background]: Tab ${tabId} domain changed: ${oldHost} → ${newHost}, clearing RPC immediately`, { tabId, hostname: newHost });
          }
        } catch (err) {
          logError("[background]: Domain comparison error:", err);
        }
      }

      // 3) Page reload control
      if (!shouldClearImmediately && changeInfo.status === "loading" && oldUrl) {
        try {
          const currentHost = new URL(oldUrl).host;
          const tabHost = new URL(tab.url || oldUrl).host;

          if (currentHost !== tabHost) {
            shouldClearImmediately = true;
            logInfo(`[background]: Tab ${tabId} page reloaded on different domain, clearing RPC immediately`, { tabId });
          }
        } catch (err) {
          logError("[background]: Page reload check error:", err);
        }
      }

      // If the domain has changed, clear it immediately
      if (shouldClearImmediately) {
        clearAudibleTimer(tabId);

        await clearRpcForTab(tabId, "domain/navigation changed").catch((err) => logError("[background:clearRpcForTab]: ", err));
        state.tabUrlMap.set(tabId, newUrl);
        return;
      }

      // 4) Audible check
      const isCurrentlyAudible = tab.audible ?? false;

      if (isCurrentlyAudible) {
        if (!tabState.isAudioPlaying) {
          tabState.isAudioPlaying = true;
          state.activeTabMap.set(tabId, tabState);
          logInfo(`[background]: Tab ${tabId} became audible, state updated`, { tabId });
        }

        // If there is an audible timer, cancel it
        if (clearAudibleTimer(tabId)) {
          logInfo(`[background]: Tab ${tabId} audible resumed, cleanup timer cancelled`, { tabId });
        }
      } else {
        // The tab no longer active → just update the state
        if (tabState.isAudioPlaying) {
          const pingRes = await safePingTab(tabId).catch(() => null);
          const isStillPlaying = !!pingRes?.isPlaying;

          if (isStillPlaying) {
            logInfo(`[background]: Tab ${tabId} not audible but isPlaying is true, keeping RPC`, { tabId });
            return;
          }

          tabState.isAudioPlaying = false;
          state.activeTabMap.set(tabId, tabState);
          logInfo(`[background]: Tab ${tabId} lost audio, will clear RPC in 5s if not recovered`, { tabId });

          // Only start a new timer if there isn't one already
          if (!state.audibleTimers.has(tabId)) {
            const timer = setTimeout(async () => {
              try {
                const t = await browser.tabs.get(tabId);
                const currentState = state.activeTabMap.get(tabId);
                const pingRes2 = await safePingTab(tabId).catch(() => null);
                const stillPlaying = pingRes2?.isPlaying;

                if (!t.audible && !stillPlaying) {
                  logInfo(`[background]: Tab ${tabId} still not audible after 5s, clearing RPC`, { tabId });
                  await clearRpcForTab(tabId, "audio stopped for 5+ seconds");
                } else {
                  logInfo(`[background]: Tab ${tabId} recovered audio within 5s, keeping RPC active`, { tabId });
                  if (currentState) {
                    currentState.isAudioPlaying = true;
                    state.activeTabMap.set(tabId, currentState);
                  }
                }
              } catch (err) {
                logInfo(`[background]: Tab ${tabId} not found during cleanup timer, removing from map`, { tabId });
                state.activeTabMap.delete(tabId);
              } finally {
                state.audibleTimers.delete(tabId);
              }
            }, 5000);

            state.audibleTimers.set(tabId, timer);
            logInfo(`[background]: Tab ${tabId} cleanup timer started (5s)`, { tabId });
          }
        }
      }
    } catch (err) {
      logError(`[background]: Tab ${tabId} onUpdated error:`, err, { tabId });
    } finally {
      if (newUrl) state.tabUrlMap.set(tabId, newUrl);
    }
  });

  // onInstalled
  browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === "install") newDotRecordInstall();
  });

  // onSuspend
  browser.runtime.onSuspend.addListener(() => {
    logInfo("[background:onSuspend]: Suspending...");

    // RPC cleanup
    for (const [tabId] of state.activeTabMap) {
      if (state.webOnlyMode) {
        sendToWebOnlyBridge({ activity: null }).catch(() => {});
      } else {
        fetch(`http://localhost:${state.serverPort}/clear-rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: `tab_${tabId}` }),
        }).catch(() => {});
      }
    }

    // Abort pending fetches
    for (const [, controller] of state.pendingFetches) {
      try {
        controller.abort();
      } catch (_) {}
    }

    // Clear the timers
    for (const [, timerId] of state.audibleTimers) {
      clearTimeout(timerId);
    }
    if (state.mainLoopTimer) clearTimeout(state.mainLoopTimer);

    // Close IndexedDB
    if (_dbPromise) {
      _dbPromise
        .then((db) => {
          try {
            db.close();
          } catch (_) {}
        })
        .catch(() => {});
    }
  });

  // Context Menu
  const manifestVersion = browser.runtime.getManifest().manifest_version;
  const contextType = manifestVersion === 3 ? "action" : "browser_action";

  const syncPauseRPCUi = async (enabled) => {
    try {
      await browser.contextMenus.update("rpcPauseRPC", { checked: enabled });
    } catch (err) {
      logError("[background:syncPauseRPCUi]: Failed to update rpc pause menu:", err);
    }
  };

  const setupContextMenus = async () => {
    try {
      await browser.contextMenus.removeAll();

      // A helper function to create menus
      const createMenu = (options) => {
        return new Promise((resolve, reject) => {
          browser.contextMenus.create(options, () => {
            if (browser.runtime.lastError) {
              const msg = browser.runtime.lastError.message || "";
              if (msg.includes("already exists") || msg.includes("duplicate id")) {
                resolve();
              } else {
                reject(new Error(browser.runtime.lastError.message));
              }
            } else {
              resolve();
            }
          });
        });
      };

      // Create the menus
      await createMenu({
        id: "fullPageMode",
        title: browser.i18n.getMessage("contextMenuFullPage"),
        contexts: [contextType],
      });

      await createMenu({
        id: "reloadExtension",
        title: browser.i18n.getMessage("contextMenuRestartExtension"),
        contexts: [contextType],
      });

      await createMenu({
        id: "clearActivity",
        title: browser.i18n.getMessage("contextMenuClearActivity"),
        contexts: [contextType],
      });

      await createMenu({
        id: "rpcPauseRPC",
        type: "checkbox",
        checked: state.rpcPaused,
        title: browser.i18n.getMessage("contextMenuPauseRPC"),
        contexts: [contextType],
      });

      logInfo("[background:setupContextMenus]: Context menus created successfully");
    } catch (err) {
      logError("[background:setupContextMenus]: Failed to create menus:", err);
    }
  };

  setupContextMenus();

  // Handle click on menu
  browser.contextMenus.onClicked.addListener(async (info, tab) => {
    // FullPage Mode Action
    if (info.menuItemId === "fullPageMode") {
      const url = browser.runtime.getURL(`popup/popup.html?fullpage=1`);
      await browser.tabs.query({ url }).then(([existing]) => {
        if (existing) {
          browser.tabs.update(existing.id, { active: true });
          browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
        } else {
          browser.tabs.create({ url });
        }
      });
    }
    // Restart Extension Action
    if (info.menuItemId === "reloadExtension") {
      await restartExtension();
    }

    if (info.menuItemId === "rpcPauseRPC") {
      const enabled = info.checked === true;
      try {
        await browser.storage.local.set({ rpcPaused: enabled });
      } catch (err) {
        logError("[background:contextMenus]: Failed to save rpc pause state:", err);
        await browser.contextMenus.update("rpcPauseRPC", { checked: !enabled }).catch(() => {});
      }
      return;
    }

    if (info.menuItemId === "clearActivity") {
      await clearAllRpcActivity();
    }
  });
};

// Iframe Listeners
const tabFrames = new Map();
function setupIframeListeners() {
  browser.runtime.onMessage.addListener((req, sender) => {
    if (req?.type === "IFRAME_REGISTER") {
      const tabId = sender.tab?.id;
      const frameId = sender.frameId;
      if (tabId != null && frameId != null && frameId !== 0) {
        if (!tabFrames.has(tabId)) tabFrames.set(tabId, new Set());
        tabFrames.get(tabId).add(frameId);
      }
      return Promise.resolve({ ok: true });
    }

    if (req?.type === "IFRAME_UNREGISTER") {
      const tabId = sender.tab?.id;
      const frameId = sender.frameId;
      tabFrames.get(tabId)?.delete(frameId);
      return Promise.resolve({ ok: true });
    }

    if (req?.type === "FETCH_IFRAME_DATA") {
      const tabId = sender.tab?.id;
      if (tabId == null) return Promise.resolve({ ok: true });

      return (async () => {
        let frames = tabFrames.get(tabId);

        if (frames === undefined) {
          try {
            const results = await browser.scripting.executeScript({
              target: { tabId, allFrames: true },
              func: () => true,
            });
            frames = new Set(results.map((r) => r.frameId).filter((id) => id !== 0));
            tabFrames.set(tabId, frames);
          } catch {
            frames = new Set();
          }
        }

        for (const frameId of frames) {
          browser.tabs.sendMessage(tabId, req, { frameId }).catch(() => {});
        }

        return { ok: true };
      })();
    }

    if (req.type === "IFRAME_DATA") {
      const tabId = sender.tab?.id;
      if (tabId != null) {
        browser.tabs.sendMessage(tabId, req, { frameId: 0 }).catch(() => {});
      }
      return { ok: true };
    }

    return undefined;
  });
}
