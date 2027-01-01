// mainParser.js - Controls all parser operations.

window.parsers = {};
window.parserMeta = [];
window.latestUserScriptData = window.latestUserScriptData || {};
window.iframeDataCache = {};
const rpcState = new window.RPCStateManager();
const processedScripts = new Set();
const settingsCache = {};
const loadingPromises = {};
const saveTimers = {};

// Iframe playback state is transient. Cache entries that are not refreshed
// within this window are stale and safe to evict, keeping the cache bounded
// for the lifetime of the document.
const IFRAME_CACHE_MAX_AGE_MS = 2 * 60 * 1000;

// Save settings
function scheduleSave(parserId) {
  if (saveTimers[parserId]) clearTimeout(saveTimers[parserId]);

  const timeoutId = setTimeout(async () => {
    try {
      const snapshot = { ...settingsCache[parserId] };

      if (!snapshot || Object.keys(snapshot).length === 0) {
        return;
      }

      // Read all parserSettings
      const { parserSettings = {} } = await browser.storage.local.get("parserSettings");

      const current = parserSettings[parserId] || {};

      // Merge parser-specific settings
      const merged = {
        ...current,
        ...snapshot,
      };

      // Write back
      await browser.storage.local.set({
        parserSettings: {
          ...parserSettings,
          [parserId]: merged,
        },
      });
    } catch (err) {
      logError(`[mainParser:settings] save error for ${parserId}:`, err, { parserId });
    } finally {
      // Release the timer entry once it has fired so it does not linger for the
      // lifetime of the document. Only clear if this entry is still the current
      // timer for the parser (a later reschedule would have replaced it).
      if (saveTimers[parserId] === timeoutId) {
        delete saveTimers[parserId];
      }
    }
  }, 120);

  saveTimers[parserId] = timeoutId;
}

// Load settings
async function loadSettingsForId(id) {
  const settingKey = `settings_${id}`;

  // Cache hit
  if (settingsCache[settingKey]) {
    return settingsCache[settingKey];
  }

  // In-flight request
  if (loadingPromises[settingKey]) {
    return loadingPromises[settingKey];
  }

  loadingPromises[settingKey] = (async () => {
    try {
      const { parserSettings = {} } = await browser.storage.local.get("parserSettings");

      const value = parserSettings[settingKey];

      if (value && typeof value === "object" && !Array.isArray(value)) {
        settingsCache[settingKey] = value;
      } else {
        settingsCache[settingKey] = {};
      }

      return settingsCache[settingKey];
    } catch (err) {
      settingsCache[settingKey] = {};
      return settingsCache[settingKey];
    } finally {
      delete loadingPromises[settingKey];
    }
  })();

  return loadingPromises[settingKey];
}

async function accessWindow(path, options = {}) {
  try {
    const result = await browser.runtime.sendMessage({
      type: "ACCESS_WINDOW",
      payload: {
        path,
        callFunction: options.call,
        args: options.args || [],
      },
    });

    if (result && typeof result === "object" && result.ok === false) {
      logError("[mainParser:settings] Error:", result.error);
      return null;
    }

    return result?.data ?? result;
  } catch (error) {
    logError("[mainParser:settings] Error:", error);
    return null;
  }
}

// Active language for parser `locales` resolution: storage override first, then
// the browser language, normalized against the parser's available languages.
async function resolveParserLocaleLang(locales) {
  let lang = (await browser.storage.local.get("lang")).lang;
  if (!lang) lang = navigator.languages?.[0] || navigator.language || "en";
  return selectLocaleLang(locales, lang);
}

// The only localized label format is the t() descriptor. Plain strings pass through.
async function resolveLabel(label, locales) {
  if (typeof label === "string") return label;
  if (!isTranslationDescriptor(label)) return "";
  return resolveTranslationDescriptor(label, locales, await resolveParserLocaleLang(locales));
}

// Stable identity for the RAW stored setting label so runtime re-runs do not
// rewrite storage. Descriptors compare by key (locale content may change
// freely); object maps and plain strings compare by value. Labels are stored
// raw on purpose so the popup can re-resolve them per `lang`.
function settingLabelIdentity(label) {
  if (isTranslationDescriptor(label)) return `t:${label.key}`;
  if (label && typeof label === "object") {
    try {
      return JSON.stringify(label);
    } catch {
      return undefined;
    }
  }
  return label;
}

async function resolveSelectOptions(options, locales) {
  return Promise.all(
    options.map(async (opt) => {
      const resolved = { ...opt, label: await resolveLabel(opt.label, locales) };
      // `label` is frozen to the language of this run. The raw descriptor is kept
      // beside it so the popup can re-resolve the text per language, the same way
      // it does for the setting label itself. Consumers that ignore it keep working.
      if (isTranslationDescriptor(opt.label)) resolved.labelRaw = opt.label;
      return resolved;
    }),
  );
}

// useSettings
/**
 * Manages custom settings for a custom user parser.
 * @async
 * @param {string} id - The identifier for the settings group
 * @param {string} key - The specific setting key within the group
 * @param {string} label - Display label for the setting
 * @param {string} [type="text"] - Type of the setting ("text" or "select")
 * @param {string|Array} [defaultValue=""] - Default value for the setting. For "select" type, should be an array of options
 * @param {*} [newValue] - New value to set (optional)
 * @throws {Error} Will throw an error if id or key is not provided
 * @returns {Promise<*>} The current value of the setting
 */
async function useSetting(id, key, label, type = "text", defaultValue = "", newValue, locales) {
  if (!key) throw new Error("useSetting requires (id, key, ...)");
  const settingKey = `settings_${id}`;

  // Ensure cache loaded
  const opts = await loadSettingsForId(id);
  const DEFAULT_OPTION_KEYS = new Set(Object.keys(DEFAULT_PARSER_OPTIONS));
  const isDefaultOption = DEFAULT_OPTION_KEYS.has(key);

  let current = opts[key];

  let shouldSave = false;

  if (isDefaultOption && current && typeof current === "object" && "label" in current) {
    delete current.label;
    shouldSave = true;
  }

  // Select option labels are resolved for the current language, but the setting
  // label itself is stored RAW (t() descriptor / plain string / object map) so
  // the popup can re-resolve it per `lang` without a storage rewrite.
  // A t() default value is resolved once to its canonical English text so the
  // stored default stays a plain string.
  const resolvedDefaultValue =
    type === "select" && Array.isArray(defaultValue)
      ? await resolveSelectOptions(defaultValue, locales)
      : isTranslationDescriptor(defaultValue)
        ? resolveTranslationDescriptor(defaultValue, locales, selectLocaleLang(locales, "en"))
        : defaultValue;

  // Initialize if not existing
  if (current === undefined) {
    if (type === "select" && Array.isArray(resolvedDefaultValue)) {
      current = isDefaultOption
        ? {
            type: "select",
            value: resolvedDefaultValue.map((opt, i) => ({
              ...opt,
              selected: opt.hasOwnProperty("selected") ? opt.selected : i === 0,
            })),
          }
        : {
            label,
            type: "select",
            value: resolvedDefaultValue.map((opt, i) => ({
              ...opt,
              selected: opt.hasOwnProperty("selected") ? opt.selected : i === 0,
            })),
          };
    } else {
      current = isDefaultOption ? { type, value: resolvedDefaultValue } : { label, type, value: resolvedDefaultValue };
    }
    shouldSave = true;
  } else {
    if (!isDefaultOption && label !== undefined && settingLabelIdentity(current.label) !== settingLabelIdentity(label)) {
      current.label = label;
      shouldSave = true;
    }
    if (current.type !== type) {
      current.type = type;
      shouldSave = true;
    }

    // Default value check (update only if the value has not changed)
    if (type === "select" && Array.isArray(resolvedDefaultValue)) {
      const oldOptions = Array.isArray(current.value) ? current.value : [];
      const newOptions = resolvedDefaultValue;

      const isDifferent =
        oldOptions.length !== newOptions.length ||
        oldOptions.some(
          (opt, i) =>
            opt.value !== newOptions[i]?.value ||
            opt.label !== newOptions[i]?.label ||
            settingLabelIdentity(opt.labelRaw) !== settingLabelIdentity(newOptions[i]?.labelRaw),
        );

      if (isDifferent) {
        const selectedValue = oldOptions.find((o) => o.selected)?.value;
        const hasMatch = newOptions.some((opt) => opt.value === selectedValue);

        current.value = newOptions.map((opt, i) => ({
          ...opt,
          selected: hasMatch ? opt.value === selectedValue : (opt.selected ?? i === 0),
        }));

        shouldSave = true;
      }
    }

    if (type !== "select") {
      if (current.value === undefined && resolvedDefaultValue !== undefined) {
        current.value = resolvedDefaultValue;
        shouldSave = true;
      } else if (isTranslationDescriptor(current.value)) {
        // Repair stale entries whose stored value is an unresolved t()
        // descriptor (seeded by an older build); new defaults are plain.
        current.value = resolveTranslationDescriptor(current.value, locales, selectLocaleLang(locales, "en"));
        shouldSave = true;
      }
    }
  }

  // Apply new value if provided and different
  if (newValue !== undefined) {
    if (type === "select" && Array.isArray(current.value)) {
      const currentSelected = current.value.find((o) => o.selected)?.value;
      if (currentSelected !== newValue) {
        current.value = current.value.map((opt) => ({
          ...opt,
          selected: opt.value === newValue,
        }));
        shouldSave = true;
      }
    } else if (current.value !== newValue) {
      current.value = newValue;
      shouldSave = true;
    }
  }

  // Persist changes
  if (shouldSave) {
    opts[key] = current;
    settingsCache[settingKey] = opts;
    scheduleSave(settingKey);
  }

  if (type === "select" && Array.isArray(current.value)) {
    return current.value.find((opt) => opt.selected)?.value;
  }
  return current.value;
}

// Initialize all parser settings
async function initializeAllParserSettings() {
  await ensureGlobalActivitySettings();

  const { userScriptsList: storedUserScriptsList = [] } = await browser.storage.local.get("userScriptsList");
  const userScriptsList = Array.isArray(storedUserScriptsList) ? storedUserScriptsList : [];

  const allStored = await browser.storage.local.get(null);

  // Extract settings_*
  const merged = {};
  for (const [key, value] of Object.entries(allStored)) {
    if (key.startsWith("settings_")) {
      merged[key] = value;
    }
  }

  if (Object.keys(merged).length) {
    const { parserSettings: existing = {} } = await browser.storage.local.get("parserSettings");
    await browser.storage.local.set({ parserSettings: { ...existing, ...merged } });
    await browser.storage.local.remove(Object.keys(merged));
  }

  // Load all existing settings into cache
  const { parserSettings = {} } = await browser.storage.local.get("parserSettings");

  // initialSettings is located in global
  const initial = window.initialSettings || {};

  // Synchronize settingsCache with the current storage
  for (const key of Object.keys(parserSettings)) {
    if (key.startsWith("settings_")) {
      settingsCache[key] = parserSettings[key];
    }
  }

  // Create defaults for initialSettings
  for (const [primaryDomain, data] of Object.entries(initial)) {
    if (!data?.urlPatterns) continue;

    // If there is a domain array, use it; if not, use the key
    const domainArg = data.domain ?? primaryDomain;

    // id always based on primaryDomain
    const resolvedPrimary = Array.isArray(domainArg) ? domainArg[0] : domainArg;
    const id = generateParserKey(resolvedPrimary, data.urlPatterns);

    const settingKey = `settings_${id}`;
    if (!settingsCache[settingKey]) {
      settingsCache[settingKey] = parserSettings[settingKey] || {};
    }
    await syncParserSettings(id, data.settings || []);
  }

  // initialize the user script settings in userScriptsList
  for (const script of userScriptsList) {
    if (!script?.id) continue;
    const settingKey = `settings_${script.id}`;
    if (!settingsCache[settingKey]) {
      settingsCache[settingKey] = parserSettings[settingKey] || {};
    }
    await syncParserSettings(script.id, script.settings || []);
  }
}

function domReady() {
  if (document.readyState === "complete" || document.readyState === "interactive") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    document.addEventListener("DOMContentLoaded", resolve, { once: true });
  });
}

window.initParsers = async function () {
  if (window.__parsersInitialized) return;
  window.__parsersInitialized = true;

  await loadAllSavedUserParsers();
  await initializeAllParserSettings();
  await scheduleParserListSave();
  await cleanupOrphanSettingsAndEnables();
};

// registerParser - Used to process all built-in parsers.
window.registerParser = async function ({
  title,
  domain,
  urlPatterns = [],
  authors = [""],
  authorsLinks = [""],
  homepage = "",
  description = "",
  category = "",
  tags = [],
  locales: rawLocales,
  mode = "listen",
  fn,
  iframeFn,
  iframeSelectors,
  iframeOrigins,
  isLibraryActivity,
  userAdd = false,
  userScript = false,
  initOnly = false,
  skipSave = false,
  parserId,
}) {
  const domains = (Array.isArray(domain) ? domain : [domain]).filter(Boolean);
  if (!domains.length || typeof fn !== "function") return;

  // Normalize once at the boundary (lowercase "-" codes, string values only) so
  // every consumer below and the popup sees the same table.
  const locales = sanitizeLocales(rawLocales);

  await domReady();

  const patternStrings = (urlPatterns || [])
    .map((p) => {
      if (typeof p === "string") return p;
      if (p instanceof RegExp) return p.source;
      return p.toString();
    })
    .sort();

  // bind the id
  const primaryDomain = domains[0];
  const id = typeof parserId === "string" && parserId ? parserId : generateParserKey(primaryDomain, urlPatterns, authors);
  const boundUseSetting = (key, label, type = "text", defaultValue = "", newValue) => useSetting(id, key, label, type, defaultValue, newValue, locales);
  const patternRegexes = (urlPatterns || []).map(parseUrlPattern);

  for (const d of domains) {
    const existingIndex = window.parsers[d]?.findIndex((p) => p.id === id && p.userScript === userScript) ?? -1;
    if (existingIndex === -1) {
      if (!window.parsers[d]) window.parsers[d] = [];
      if (window.parsers[d].some((p) => p.id === id)) continue;
    }

    const parser = {
      id,
      title,
      patterns: patternRegexes,
      authors,
      authorsLinks,
      homepage,
      description,
      category,
      tags,
      ...(locales && { locales }),
      mode,
      iframeFn,
      iframeSelectors,
      iframeOrigins,
      isLibraryActivity,
      userScript,
      parse: async () => {
        const needsIframe = iframeFn || iframeSelectors;
        if (needsIframe) {
          fetchIframeData(primaryDomain, iframeSelectors).catch(() => {});
        }

        if (initOnly) return null;

        const CLEAR_SENTINEL = Object.freeze({ __clear: true });

        const rawData = await fn({
          useSetting: boundUseSetting,
          accessWindow,
          iframeData: window.iframeDataCache[primaryDomain] ?? null,
          clearActivity: () => CLEAR_SENTINEL,
        });

        if (!rawData || rawData?.__clear) return null;

        // Resolve translation descriptors (the sandbox t() helper) into plain
        // strings before normalization and RPC forwarding. The parser's own
        // `locales` metadata is the single translation source.
        const resolvedData = containsTranslationDescriptor(rawData) ? resolveTranslationDescriptors(rawData, locales, await resolveParserLocaleLang(locales)) : rawData;

        // RAW EXTRACTION
        let { timePassed = "", duration: durationElem = "" } = resolvedData;
        const { position: rawPosition, ...rest } = resolvedData;

        if (!timePassed && typeof rawPosition === "number") timePassed = rawPosition;
        if (!durationElem && typeof rest.duration === "number") durationElem = rest.duration;

        const [tp, dur] = extractTimeParts(timePassed);
        if (tp && dur) {
          timePassed = tp;
          durationElem = dur;
        } else {
          const [tp2, dur2] = extractTimeParts(durationElem);
          if (tp2 && dur2) {
            timePassed = tp2;
            durationElem = dur2;
          }
        }

        const rawTime = parseTime(timePassed);
        const rawDuration = parseTime(durationElem);

        const rawTimeValid = rawTime !== null && isFinite(rawTime);
        const rawDurValid = rawDuration !== null && isFinite(rawDuration) && rawDuration > 0;

        // NORMALIZATION
        const normalized = await normalizeTitleAndArtist(rest.title ?? "", rest.artist ?? "");

        const cleanTitle = truncate(normalized.title, 128, { fallback: "_Unknown Title_" });
        const cleanArtist = truncate(normalized.artist, 128, { fallback: "-1" });

        if (cleanTitle === "_Unknown Title_") return null;

        // TRACK CHANGE
        const lastAct = rpcState.lastActivity;
        const sameTrack = lastAct && lastAct.title === cleanTitle && lastAct.artist === cleanArtist;
        if (!sameTrack) rpcState.reset();

        // NORMAL PATH (valid time and duration)
        if (rawTimeValid && rawDurValid) {
          rpcState.lastValidPosition = rawTime;
          rpcState.lastValidDuration = rawDuration;

          if (!rpcState.calculatedTotalDuration || rawDuration > rpcState.calculatedTotalDuration) {
            rpcState.calculatedTotalDuration = rawDuration;
          }

          if (rpcState.hasOnlyDuration) {
            rpcState.hasOnlyDuration = false;
            rpcState.hasOnlyDurationCount = 0;
            rpcState.resetDurationTimer();
          }

          const pos = Math.max(0, Math.min(rawTime, rawDuration));
          const progress = Math.min(100, (pos / rawDuration) * 100);

          return {
            ...rest,
            mode,
            title: cleanTitle,
            artist: cleanArtist,
            source: !rest.source ? title : rest.artist === rest.source ? cleanTitle : rest.source,
            timePassed: pos,
            position: pos,
            duration: rawDuration,
            progress,
            isPlaying: rest.isPlaying,
            isRemainingMode: false,
            hasOnlyDuration: false,
          };
        }

        // FALLBACK PATH (valid time or duration)
        if (rawTimeValid) rpcState.lastValidPosition = rawTime;
        if (rawDurValid) rpcState.lastValidDuration = rawDuration;

        rpcState.updateModes(rawTime, rawDuration);

        // Position Resolution
        let finalPos;
        if (!rawTimeValid) {
          finalPos = rpcState.hasOnlyDuration ? rpcState.getDurationTimer() : (rpcState.lastValidPosition ?? 0);
        } else {
          finalPos = rawTime;
        }

        // Duration Resolution
        let finalDur = rawDurValid ? rawDuration : (rpcState.lastValidDuration ?? rpcState.calculatedTotalDuration ?? 0);

        // Remaining Mode - rawDuration negative (remaining time)
        if (rpcState.isRemainingMode && typeof rawDuration === "number" && rawDuration < 0) {
          const remaining = Math.abs(rawDuration);

          if (rawTimeValid) {
            finalPos = rawTime;
            finalDur = rawTime + remaining;
            rpcState.calculatedTotalDuration = finalDur;
          } else {
            rpcState.calculatedTotalDuration ??= (rpcState.lastValidPosition ?? rpcState.getDurationTimer()) + remaining;
            finalDur = rpcState.calculatedTotalDuration;
            finalPos = Math.max(0, finalDur - remaining);
          }
        }

        // Duration Lock - prevent the total time from decreasing
        if (rawDurValid && (!rpcState.calculatedTotalDuration || rawDuration > rpcState.calculatedTotalDuration)) {
          rpcState.calculatedTotalDuration = rawDuration;
        }

        if (rpcState.calculatedTotalDuration && finalDur < rpcState.calculatedTotalDuration) {
          finalDur = rpcState.calculatedTotalDuration;
        }

        // Timer Override - only when there is no real position
        if (rpcState.hasOnlyDuration && !rawTimeValid) {
          finalPos = Math.min(Math.max(0, rpcState.getDurationTimer()), finalDur || Infinity);
        }

        // Lock the duration for Remaining mode
        if (rpcState.isRemainingMode && rpcState.calculatedTotalDuration) {
          finalDur = rpcState.calculatedTotalDuration;
        }

        // Final Clamp
        if (finalPos != null && finalDur > 0) {
          finalPos = Math.max(0, Math.min(finalPos, finalDur));
        }

        const progress = finalDur > 0 && finalPos != null ? Math.min(100, (finalPos / finalDur) * 100) : 0;

        return {
          ...rest,
          mode,
          title: cleanTitle,
          artist: cleanArtist,
          source: !rest.source ? title : rest.artist === rest.source ? cleanTitle : rest.source,
          timePassed: finalPos ?? 0,
          position: finalPos ?? 0,
          duration: finalDur ?? 0,
          progress,
          isPlaying: rest.isPlaying,
          isRemainingMode: rpcState.isRemainingMode,
          hasOnlyDuration: rpcState.hasOnlyDuration,
        };
      },
      userAdd,
    };

    if (existingIndex >= 0) {
      Object.assign(window.parsers[d][existingIndex], parser);
    } else {
      window.parsers[d].push(parser);
    }
  }

  if (!userScript) {
    if (!window.parserMeta.some((m) => m.id === id)) {
      window.parserMeta.push({
        id,
        title,
        domain: domains,
        urlPatterns: patternStrings,
        authors,
        authorsLinks,
        description,
        category,
        tags,
        mode,
        homepage,
        ...(locales && { locales }),
        userAdd,
        userScript,
      });
    }

    window.parserMeta.sort((a, b) => {
      const aTitle = a.title || (Array.isArray(a.domain) ? a.domain[0] : a.domain) || "";
      const bTitle = b.title || (Array.isArray(b.domain) ? b.domain[0] : b.domain) || "";
      return aTitle.toLowerCase().localeCompare(bTitle.toLowerCase());
    });
  }

  if (!skipSave) {
    scheduleParserListSaveOnce();
  }
};

// Save parser metadata to storage
let scheduleSaveTimeout = null;

// It is used after RegisterParser operations to save to local storage once.
function scheduleParserListSaveOnce(delay = 1000) {
  if (scheduleSaveTimeout) clearTimeout(scheduleSaveTimeout);

  scheduleSaveTimeout = setTimeout(() => {
    scheduleParserListSave();
  }, delay);
}

async function scheduleParserListSave() {
  try {
    const meta = (window.parserMeta || []).filter((p) => p.id && p.domain && p.title && p.urlPatterns);
    const parserList = [];
    let { userScriptsList = [] } = await browser.storage.local.get(["userScriptsList"]);

    if (userScriptsList.length) {
      userScriptsList = userScriptsList.map((u) => ({
        ...u,
        id: u.id,
        urlPatterns: u.urlPatterns || [".*"],
        userScript: true,
      }));
    }

    const getTitle = (item) => item.title || (Array.isArray(item.domain) ? item.domain[0] : item.domain) || "";

    const mergedList = [...new Map([...parserList, ...meta, ...userScriptsList].map((item) => [item.id, item])).values()].sort((a, b) =>
      getTitle(a).toLowerCase().localeCompare(getTitle(b).toLowerCase()),
    );

    await browser.storage.local.set({ parserList: mergedList });

    // Apply UserScript Settings
    if (userScriptsList.length) {
      const allScripts = userScriptsList;
      for (const script of allScripts) {
        if (!script?.id || processedScripts.has(script.id)) continue;
        processedScripts.add(script.id);

        const settings = script.settings || [];
        await syncParserSettings(script.id, settings);
      }
    }
  } catch (error) {
    logError("[mainParser:scheduleParserListSave] Error saving parser list:", error);
  }
}

// Get current activity info based on website and parser list
window.getActivityInfoLastActivity = null;
window.getActivityInfo = async function () {
  try {
    const hostname = location.hostname.replace(/^www\./, "").toLowerCase();
    const pathname = location.pathname;

    const exactParsers = window.parsers?.[hostname] || [];
    const wildcardParsers = Object.entries(window.parsers || {})
      .filter(([key]) => key.startsWith("*.") && isDomainMatch(key, hostname))
      .flatMap(([, parsers]) => parsers);

    const domainParsers = [...exactParsers, ...wildcardParsers];
    if (!domainParsers.length) return null;

    for (const parser of domainParsers) {
      try {
        const matches = parser.patterns?.some((re) => re.test(pathname));
        if (matches) {
          const { parserEnabledState = {} } = await browser.storage.local.get("parserEnabledState");
          const isEnabled = parserEnabledState[`enable_${parser.id}`] !== false;

          if (isEnabled) {
            const activity = await parser.parse();

            if (activity) {
              // String Extraction
              let dataTitle = String(activity.title || "").trim();
              let dataArtist = String(activity.artist || "").trim();
              let dataSource = String(activity.source || "").trim();

              // return null if there is no title, no artist and it is a library activity
              if (!activity.title && !activity.artist && parser.isLibraryActivity) return null;

              // Normalization
              const normalized = await normalizeTitleAndArtist(dataTitle, dataArtist);
              dataTitle = normalized?.title || dataTitle;
              dataArtist = normalized?.artist || dataArtist;

              dataTitle = truncate(dataTitle, 128, { fallback: "_Unknown Title_" });
              dataArtist = truncate(dataArtist, 128, { fallback: "-1" });
              dataSource = truncate(dataSource || parser.title || "", 32, { fallback: "_Unknown Source_" });

              if (dataTitle === "_Unknown Title_") return null;

              const currentData = { title: dataTitle, artist: dataArtist, source: dataSource };
              const isChanged =
                !window.getActivityInfoLastActivity ||
                window.getActivityInfoLastActivity.title !== currentData.title ||
                window.getActivityInfoLastActivity.artist !== currentData.artist ||
                window.getActivityInfoLastActivity.source !== currentData.source;

              // Apply parser filters and replacements
              const filterResult = await applyParserFilters(parser.id, dataArtist, dataTitle);
              if (filterResult.shouldBlock) {
                if (isChanged)
                  logInfo(`[mainParser]: Activity blocked: ${dataArtist} - ${dataTitle} (Parser: ${parser.id} | Filter: ${filterResult.filterId})`, {
                    parserId: parser.id,
                  });
                window.getActivityInfoLastActivity = currentData;
                return "blocked";
              }

              // Apply replacements if any
              if (filterResult.replaced) {
                dataArtist = filterResult.artist;
                dataTitle = filterResult.title;
                if (isChanged)
                  logInfo(`[mainParser]: Activity replaced: ${dataArtist} - ${dataTitle} (Parser: ${parser.id} | Filter: ${filterResult.filterId})`, {
                    parserId: parser.id,
                  });
                window.getActivityInfoLastActivity = currentData;
              }

              activity.title = dataTitle;
              activity.artist = dataArtist;
              activity.source = dataSource;
              return activity;
            }
          }
        }
      } catch (err) {
        logError(`[mainParser]: Parser ${parser.id} failed:`, err, { parserId: parser.id });
        continue;
      }
    }

    return null;
  } catch (err) {
    logError("[mainParser]: getActivityInfo error:", err);
    return null;
  }
};

// Apply parser filters and replacements
async function applyParserFilters(parserId, artist, title) {
  try {
    const { parserFilters = [] } = await browser.storage.local.get("parserFilters");

    if (!parserFilters || parserFilters.length === 0) {
      return { shouldBlock: false, replaced: false, artist, title };
    }

    // Normalize strings for comparison (case-insensitive)
    const normalizedArtist = artist.toLowerCase().trim();
    const normalizedTitle = title.toLowerCase().trim();

    for (const filter of parserFilters) {
      // Check if this filter applies to current parser
      const appliesToParser = filter.parsers.includes("*") || filter.parsers.includes(parserId);

      if (!appliesToParser) {
        continue;
      }

      // Determine if this is a replace filter or block filter
      const isReplaceFilter = filter.entries.some((e) => e.replaceArtist || e.replaceTitle);

      // Check each entry in the filter
      for (const entry of filter.entries) {
        const filterArtist = (entry.artist || "").toLowerCase().trim();
        const filterTitle = (entry.title || "").toLowerCase().trim();

        // If both are empty, skip this entry
        if (!filterArtist && !filterTitle) {
          continue;
        }

        // Check if current activity matches the filter entry
        const artistMatch = !filterArtist || normalizedArtist === filterArtist;
        const titleMatch = !filterTitle || normalizedTitle === filterTitle;

        // If both conditions match for this entry
        if (artistMatch && titleMatch) {
          if (isReplaceFilter) {
            // Apply replacement
            const newArtist = entry.replaceArtist?.trim() || artist;
            const newTitle = entry.replaceTitle?.trim() || title;

            return {
              shouldBlock: false,
              replaced: true,
              artist: newArtist,
              title: newTitle,
              filterId: filter.id,
            };
          } else {
            // Block the activity
            return {
              shouldBlock: true,
              replaced: false,
              artist,
              title,
              filterId: filter.id,
            };
          }
        }
      }
    }

    return { shouldBlock: false, replaced: false, artist, title };
  } catch (err) {
    logError("[mainParser:applyParserFilters]: error:", err);
    return { shouldBlock: false, replaced: false, artist, title };
  }
}

function getBestVideo(videoEls) {
  const isAdLike = (el) => {
    const parent = el.closest("[class]");
    if (!parent) return false;
    return [...parent.classList].some((c) => /ad|ads|advertisement|preroll/i.test(c));
  };

  const isFloating = (el) => {
    const parent = el.closest("[class]");
    if (!parent) return false;
    return [...parent.classList].some((c) => /float|pip|mini/i.test(c));
  };

  const scoreVideo = (v) => {
    if (isHiddenEl(v)) return -Infinity;

    let score = 0;
    if (!v.paused) score += 50;
    if (v.duration > 60) score += 20;
    score += 30;
    if (isAdLike(v)) score -= 40;
    if (isFloating(v)) score -= 20;
    score += getRectArea(v) / 1000;

    return score;
  };

  let videoEl = null;
  let bestScore = -Infinity;

  for (const v of videoEls) {
    if (!(v instanceof HTMLVideoElement)) continue;

    const score = scoreVideo(v);

    if (score > bestScore) {
      bestScore = score;
      videoEl = v;
    }
  }

  return videoEl
    ? { el: videoEl, duration: videoEl.duration ?? null, currentTime: videoEl.currentTime ?? null, playing: !videoEl.paused, area: getRectArea(videoEl) }
    : {};
}

function getBestData(iframeData, videoData) {
  const isValidNumber = (n) => typeof n === "number" && !Number.isNaN(n);

  const normalize = (data) => {
    if (!data) return null;

    return {
      duration: isValidNumber(data.duration) ? data.duration : null,
      currentTime: isValidNumber(data.currentTime) ? data.currentTime : 0,
      paused: typeof data.paused === "boolean" ? data.paused : null,
      playing: typeof data.playing === "boolean" ? data.playing : data.paused === false,
    };
  };

  const candidates = [normalize(iframeData), normalize(videoData)].filter(Boolean);

  if (candidates.length === 0) return {};

  if (candidates.length === 1) return candidates[0];

  const score = (d) => {
    let s = 0;

    // duration strong signal
    if (d.duration !== null && d.duration > 0) s += 3;

    // is currentTime meaningful
    if (d.currentTime > 0) s += 1;

    // additional signal if there is pause information

    if (typeof d.paused === "boolean") s += 1;

    // if playing true, strong signal
    if (d.playing === true) s += 2;

    // if area is meaningful, add it to the score
    if (d.area > 0) s += Math.log(d.area) * 0.5;

    return s;
  };

  const [a, b] = candidates;
  const scoreA = score(a);
  const scoreB = score(b);

  if (scoreA > scoreB) return a;
  if (scoreB > scoreA) return b;

  // if equal, the one with the greater duration
  if (a.duration && b.duration) {
    return a.duration >= b.duration ? a : b;
  }

  // last fallback: prefer the video element
  return videoData || iframeData || {};
}

// Session nonce validation for USER_SCRIPT_* postMessages. A hostile page can
// post from the same window, so these channels only accept messages whose nonce
// matches the background-side "userScriptNonces" map (see userScriptWorker.js).
const USER_SCRIPT_NONCES_KEY = "userScriptNonces";
const USER_SCRIPT_NONCE_VALIDATED_TYPES = new Set([
  "USER_SCRIPT_TRACK_DATA",
  "USER_SCRIPT_CLEAR_ACTIVITY",
  "USER_SCRIPT_USE_SETTING_REQUEST",
  "USER_SCRIPT_MEMO_SET",
  "USER_SCRIPT_MEMO_GET",
  "USER_SCRIPT_IFRAME_DATA_REQUEST",
  "USER_SCRIPT_OPENER_DATA_REQUEST",
  "USER_SCRIPT_LOG",
  "USER_SCRIPT_HISTORY_BLOCK",
  "USER_SCRIPT_PAUSED_REQUEST",
  "USER_SCRIPT_ALSO_REGISTER_TABS",
  "QUERY_PARSER_READY",
]);
let userScriptNonceMap = null;
let userScriptNonceMapReady = getUserScriptNonceMap();
let userScriptNonceWarnSpent = false;

function getUserScriptNonceMap() {
  return browser.storage.local
    .get(USER_SCRIPT_NONCES_KEY)
    .then((res) => {
      userScriptNonceMap = res[USER_SCRIPT_NONCES_KEY] ?? null;
      return userScriptNonceMap;
    })
    .catch(() => {
      userScriptNonceMap = null;
      return null;
    });
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (Object.hasOwn(changes, USER_SCRIPT_NONCES_KEY)) {
    userScriptNonceMap = changes[USER_SCRIPT_NONCES_KEY].newValue ?? null;
    userScriptNonceMapReady = Promise.resolve(userScriptNonceMap);
  }
  if (Object.hasOwn(changes, "rpcPaused")) {
    window.postMessage({ type: "USER_SCRIPT_RPC_PAUSED", paused: changes.rpcPaused.newValue === true }, "*");
  }
});

// A message is genuine only when its nonce matches the stored nonce of its script id.
function isUserScriptMessageAuthorized(msg) {
  if (!userScriptNonceMap || typeof userScriptNonceMap !== "object") return false;
  if (typeof msg.nonce !== "string" || !msg.nonce) return false;
  const id = typeof msg.id === "string" && msg.id ? msg.id : typeof msg.data?.id === "string" && msg.data.id ? msg.data.id : null;
  if (!id || typeof id !== "string") return false;
  return userScriptNonceMap[id] === msg.nonce;
}

async function isUserScriptPostMessageAllowed(event) {
  if (event.origin !== location.origin) return false;
  if (!USER_SCRIPT_NONCE_VALIDATED_TYPES.has(event.data?.type)) return true;
  await userScriptNonceMapReady;
  const allowed = isUserScriptMessageAuthorized(event.data);
  if (!allowed && !userScriptNonceWarnSpent) {
    userScriptNonceWarnSpent = true;
    logWarn("[mainParser]: Rejected unauthenticated USER_SCRIPT_* message (missing or invalid nonce)");
  }
  return allowed;
}

// userScript Manager Listener
const lastUseScriptRequest = Object.create(null);
const firstTrackSentDomains = new Set();

// Validation contract for USER_SCRIPT_LOG messages.
// Generated userscripts run in the MAIN/USER_SCRIPT world, so a page can also post
// this message type: the payload is therefore treated as untrusted input and is
// only ever forwarded as small, bounded strings.
const USER_SCRIPT_LOG_LEVELS = { error: "error", warn: "warn", info: "info" };
const USER_SCRIPT_LOG_MAX_EVENT = 120;
const USER_SCRIPT_LOG_MAX_ID = 128;
const USER_SCRIPT_LOG_MAX_DATA = 2048;
const userScriptLogDedupe = Object.create(null);

function handleUserScriptLogMessage(msg) {
  const level = USER_SCRIPT_LOG_LEVELS[msg.level] || USER_SCRIPT_LOG_LEVELS.info;
  const event = typeof msg.event === "string" ? msg.event.slice(0, USER_SCRIPT_LOG_MAX_EVENT) : "unknown";
  const id = typeof msg.id === "string" ? msg.id.slice(0, USER_SCRIPT_LOG_MAX_ID) : "unknown";

  let data;
  if (msg.data === undefined || msg.data === null) {
    data = "";
  } else if (typeof msg.data === "object" && !Array.isArray(msg.data)) {
    try {
      const serialized = JSON.stringify(msg.data);
      data = serialized && serialized.length > USER_SCRIPT_LOG_MAX_DATA ? "[truncated]" : serialized;
    } catch {
      data = "[unserializable]";
    }
  } else {
    data = String(msg.data).slice(0, USER_SCRIPT_LOG_MAX_DATA);
  }
  if (typeof data === "string" && data.includes("\n")) data = data.split("\n")[0];

  // Deduplicate: identical (id, level, event, data) lines are logged once per minute.
  const dedupeKey = `${id} ${level} ${event} ${data}`;
  const now = Date.now();
  if (userScriptLogDedupe[dedupeKey] && now - userScriptLogDedupe[dedupeKey] < 60000) return;
  userScriptLogDedupe[dedupeKey] = now;

  // Evict expired dedupe entries so the map cannot grow unboundedly for the
  // lifetime of the document. Entries older than the 60s suppression window no
  // longer suppress any future message and are safe to drop.
  const dedupeCutoff = now - 60000;
  for (const key of Object.keys(userScriptLogDedupe)) {
    if (userScriptLogDedupe[key] <= dedupeCutoff) {
      delete userScriptLogDedupe[key];
    }
  }

  const entry = `[mainParser:userScript] [${id}] ${event}${data ? ` ${data}` : ""}`;
  const meta = { parserId: id };
  if (level === "error") logError(entry, meta);
  else if (level === "warn") logWarn(`%c[WEB-PRESENCE - WARN]%c ${entry}`, "color:#ff9800; font-weight:bold;", "color:#fff;", meta);
  else logInfo(entry, meta);
}

window.addEventListener("message", async (event) => {
  if (event.source !== window) return;
  if (!(await isUserScriptPostMessageAllowed(event))) return;
  const msg = event.data;

  if (msg?.type === "USER_SCRIPT_USE_SETTING_REQUEST") {
    const { id, key, label, inputType, defaultValue, requestId } = msg;
    // The nonce gate already proves the sender; this guard protects the parserSettings write path.
    if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(id) || !userScriptNonceMap || !Object.hasOwn(userScriptNonceMap, id)) {
      return;
    }
    try {
      const result = await useSetting(id, key, label, inputType, defaultValue === "" ? undefined : defaultValue, undefined, sanitizeLocales(msg.locales));
      // Send back the result
      window.postMessage(
        {
          type: "USER_SCRIPT_USE_SETTING_RESPONSE",
          requestId,
          value: result,
        },
        "*",
      );
    } catch (err) {
      window.postMessage(
        {
          type: "USER_SCRIPT_USE_SETTING_RESPONSE",
          requestId,
          error: err.message,
        },
        "*",
      );
    }
  }
  if (msg?.type === "QUERY_PARSER_READY") {
    if (window.__parserSystemReady) window.postMessage({ type: "PARSER_READY" }, "*");
    return;
  }
  if (msg?.type === "USER_SCRIPT_MEMO_SET") {
    const { id, scope, data } = msg;
    browser.runtime.sendMessage({ type: "MEMO_SET", scriptId: id, scope, data }).catch(() => {});
  }

  if (msg?.type === "USER_SCRIPT_MEMO_GET") {
    const { id, requestId } = msg;
    let data = null;
    try {
      const res = await browser.runtime.sendMessage({ type: "MEMO_GET", scriptId: id });
      data = res?.ok ? res.data : null;
    } catch {}
    window.postMessage({ type: "USER_SCRIPT_MEMO_RESPONSE", requestId, data }, "*");
  }

  if (msg?.type === "USER_SCRIPT_CLEAR_ACTIVITY") {
    const domain = msg.domain || location.host;
    const hadData = window.latestUserScriptData[domain] && !window.latestUserScriptData[domain].__clear;
    window.latestUserScriptData[domain] = { __clear: true };

    if (hadData) {
      browser.runtime.sendMessage({ type: "CLEAR_RPC" }).catch(() => {});
    }
  } else if (msg?.type === "USER_SCRIPT_LOG") {
    handleUserScriptLogMessage(msg);
    return;
  } else if (msg?.type === "USER_SCRIPT_PAUSED_REQUEST") {
    const reply = (paused, match) => window.postMessage({ type: "USER_SCRIPT_PAUSED_RESPONSE", requestId: msg.requestId, paused, match }, "*");
    Promise.all([
      browser.storage.local
        .get("rpcPaused")
        .then((res) => res.rpcPaused === true)
        .catch(() => false),
      browser.runtime
        .sendMessage({ type: "IS_HOSTNAME_MATCH" })
        .then((res) => res?.ok === true && res?.match !== false)
        .catch(() => false),
    ])
      .then(([paused, match]) => reply(paused, match))
      .catch(() => reply(false, false));
    return;
  } else if (msg?.type === "USER_SCRIPT_IFRAME_DATA_REQUEST") {
    const { requestId, id, iframeSelectors } = msg;
    const key = id;
    fetchIframeData(key, iframeSelectors).then((data) => {
      window.postMessage(
        {
          type: "USER_SCRIPT_IFRAME_DATA_RESPONSE",
          requestId,
          data: data ?? null,
        },
        "*",
      );
    });
  } else if (msg?.type === "USER_SCRIPT_OPENER_DATA_REQUEST") {
    const { requestId, id } = msg;
    let data = null;
    try {
      const res = await browser.runtime.sendMessage({ type: "USER_SCRIPT_OPENER_DATA_REQUEST", scriptId: id });
      data = res?.ok ? (res.data ?? null) : null;
    } catch {}
    window.postMessage({ type: "USER_SCRIPT_OPENER_DATA_RESPONSE", requestId, data }, "*");
  } else if (msg?.type === "USER_SCRIPT_HISTORY_BLOCK") {
    const { blocked, reason, id } = msg;
    browser.runtime
      .sendMessage({
        type: "HISTORY_BLOCK",
        blocked: Boolean(blocked),
        reason: typeof reason === "string" ? reason : null,
        scriptId: typeof id === "string" ? id : null,
      })
      .catch(() => {});
  }
  if (msg?.type === "USER_SCRIPT_ALSO_REGISTER_TABS") {
    if (typeof msg.id === "string") {
      browser.runtime
        .sendMessage({
          type: "USER_SCRIPT_ALSO_REGISTER_TABS",
          scriptId: msg.id,
        })
        .catch(() => {});
    }
  }
  if (msg?.type === "USER_SCRIPT_TRACK_DATA") {
    // Handle User Script Track Data
    const domain = msg.data.domain || location.host;

    window.latestUserScriptData[domain] = msg.data.activity;

    if (typeof window.registerParser === "function") {
      const autoDetectEnabled = msg.data.mode === "watch" && msg.data.watchAutoDetect && msg.data.watchAutoDetect !== "disable";
      window.registerParser?.({
        parserId: typeof msg.data.id === "string" ? msg.data.id : undefined,
        title: msg.data.title,
        domain: msg.data.domains || msg.data.domain,
        authors: msg.data.authors,
        authorsLinks: msg.data.authorsLinks,
        homepage: msg.data.homepage,
        description: msg.data.description,
        category: msg.data.category,
        tags: msg.data.tags,
        urlPatterns: msg.data.urlPatterns,
        mode: msg.data.mode,
        watchAutoDetect: msg.data.watchAutoDetect,
        ...(msg.data.locales && { locales: msg.data.locales }),
        userAdd: false,
        userScript: true,
        skipSave: true,
        ...(msg.data.isLibraryActivity && {
          isLibraryActivity: msg.data.isLibraryActivity,
        }),
        fn: async function ({ iframeData }) {
          try {
            const activity = window.latestUserScriptData[msg.data.domain];
            if (!activity) return null;
            if (activity.__clear) return { __clear: true };

            const videoData = autoDetectEnabled ? getBestVideo(document.querySelectorAll("video")) : null;
            const { duration, currentTime, playing } = iframeData || videoData ? getBestData(iframeData, videoData) : {};

            return {
              title: activity.title,
              artist: activity.artist,
              image: activity.image,
              source: activity.source,
              link: activity.link || activity.songUrl,
              timePassed: currentTime || activity.timePassed,
              duration: duration || activity.duration,
              buttons: activity.buttons,
              mode: msg.data.mode,
              category: msg.data.category,
              isPlaying: Boolean(activity.isPlaying || playing),
            };
          } catch (err) {
            logError("[mainParser:userScript]: User script parser error:", err);
            return null;
          }
        },
        ...(autoDetectEnabled && {
          iframeFn: true,
        }),
        ...(msg.data.iframeSelectors && {
          iframeSelectors: msg.data.iframeSelectors,
        }),
      });
    }
  }
});

// Load Selector Parsers
async function loadAllSavedUserParsers() {
  const settings = await browser.storage.local.get("userParserSelectors");
  const parserArray = settings.userParserSelectors;

  if (!Array.isArray(parserArray)) return;

  let loadedCount = 0;

  for (const data of parserArray) {
    if (!data.selectors || !data.domain) continue;

    const getParsed = (key) => {
      try {
        const sel = data.selectors[key];
        if (!sel) return { elem: null, parsed: null };
        const parsed = parseIgnoreSelector(sel);
        const elem = querySelectorDeep(parsed.cleanSelector);
        return { elem: elem ? resolveTarget(elem, parsed) : null, parsed };
      } catch (e) {
        logError(`[mainParser:loadAllSavedUserParsers]: Selector error for key "${key}" in domain "${data.domain}":`, e);
        return { elem: null, parsed: null };
      }
    };

    const get = (key) => getParsed(key).elem;

    const rawDomain = Array.isArray(data.domain) ? data.domain[0] : data.domain;
    const hostname = (typeof rawDomain === "string" ? rawDomain : String(rawDomain)).toLowerCase();
    const locHostname = location.hostname.replace(/^www\./, "").toLowerCase();
    const autoDetectEnabled = data.selectors.mode === "watch" && data.selectors.watchAutoDetect && data.selectors.watchAutoDetect !== "disable";

    if (!isDomainMatch(hostname, locHostname)) continue;

    loadedCount++;

    window.registerParser?.({
      domain: hostname,
      title: data.title || hostname,
      urlPatterns: data.urlPatterns,
      userAdd: true,
      mode: data.selectors.mode || "listen",
      fn: async function ({ iframeData }) {
        if (!isDomainMatch(hostname, locHostname)) return null;

        try {
          const videoData = autoDetectEnabled ? getBestVideo(document.querySelectorAll("video")) : null;
          const { duration, currentTime, playing } = iframeData || videoData ? getBestData(iframeData, videoData) : {};

          const title = getText(data.selectors["title"]) || getPlainText(data.selectors["title"]) || "";
          const artistRaw = getText(data.selectors["artist"]) || getPlainText(data.selectors["artist"]);
          const artist = artistRaw ? artistRaw : "-1";
          const source = getText(data.selectors["source"]) || getPlainText(data.selectors["source"]) || "";
          const image = getImage(data.selectors["image"]);
          const parsedText = (entry) => (entry.elem ? extractText(entry.elem, entry.parsed) : "");
          const linkParsed = getParsed("link");
          const buttonLinkParsed = getParsed("buttonLink");
          const buttonTextParsed = getParsed("buttonText");
          const buttonLink2Parsed = getParsed("buttonLink2");
          const buttonText2Parsed = getParsed("buttonText2");

          const link = getSafeHref(() => linkParsed.elem, "link", data.link || data.songUrl || location.href, linkParsed.parsed?.attr);
          const buttonLink = getSafeHref(() => buttonLinkParsed.elem, "buttonLink", data.selectors.buttonLink, buttonLinkParsed.parsed?.attr);
          const buttonText = parsedText(buttonTextParsed) || data.selectors.buttonText || null;
          const buttonLink2 = getSafeHref(() => buttonLink2Parsed.elem, "buttonLink2", data.selectors.buttonLink2, buttonLink2Parsed.parsed?.attr);
          const buttonText2 = parsedText(buttonText2Parsed) || data.selectors.buttonText2 || null;

          return {
            title,
            artist,
            image,
            source: !source || artist === source ? data.title || hostname : source,
            link,
            timePassed: currentTime || getText(data.selectors["timePassed"]) || "",
            duration: duration || getText(data.selectors["duration"]) || "",
            isPlaying: Boolean(get("isPlaying") || playing),
            mode: data.selectors.mode || "listen",
            buttons: [
              buttonLink && buttonText
                ? {
                    link: buttonLink,
                    text: buttonText,
                  }
                : null,
              buttonLink2 && buttonText2
                ? {
                    link: buttonLink2,
                    text: buttonText2,
                  }
                : null,
            ].filter(Boolean),
          };
        } catch (e) {
          logError(`[mainParser:selectorParser]: Selector parser error (${hostname}):`, e);
          return null;
        }
      },

      ...(autoDetectEnabled && {
        iframeFn: true,
      }),
    });
  }

  if (loadedCount) logInfo(`[mainParser:loadAllSavedUserParsers]: Loaded ${loadedCount} saved selector parsers`);
}

// Sync Parser Settings
async function syncParserSettings(id, declaredSettings = []) {
  const settingKey = `settings_${id}`;

  if (!settingsCache[settingKey]) {
    const { parserSettings = {} } = await browser.storage.local.get("parserSettings");
    settingsCache[settingKey] = parserSettings[settingKey] || {};
  }

  const declaredKeys = new Set([...Object.keys(DEFAULT_PARSER_OPTIONS), ...declaredSettings.map((s) => s.key)]);

  const cached = settingsCache[settingKey];
  let changed = false;

  for (const key of Object.keys(cached)) {
    if (!declaredKeys.has(key)) {
      logInfo(`[mainParser:settings]: Deleting orphan key "${key}" from parser "${id}"`);
      delete cached[key];
      changed = true;
    }
  }

  if (changed) {
    if (saveTimers[settingKey]) {
      clearTimeout(saveTimers[settingKey]);
      delete saveTimers[settingKey];
    }

    settingsCache[settingKey] = cached;

    const { parserSettings = {} } = await browser.storage.local.get("parserSettings");
    await browser.storage.local.set({
      parserSettings: { ...parserSettings, [settingKey]: cached },
    });
  }

  for (const [key, opt] of Object.entries(DEFAULT_PARSER_OPTIONS)) {
    await useSetting(id, key, opt.label, opt.type, opt.value);
  }

  for (const s of declaredSettings) {
    await useSetting(id, s.key, s.label, s.type, s.defaultValue);
  }
}

// Cleanup Orphan Settings And Enables
async function cleanupOrphanSettingsAndEnables() {
  try {
    const {
      userScriptsList = [],
      userParserSelectors = [],
      parserSettings = {},
      parserEnabledState = {},
      [GLOBAL_SETTINGS_OPTOUT_KEY]: globalSettingsOptOut = {},
    } = await browser.storage.local.get(["userScriptsList", "userParserSelectors", "parserSettings", "parserEnabledState", GLOBAL_SETTINGS_OPTOUT_KEY]);

    // At least one of them must be filled
    if (!userScriptsList.length && !userParserSelectors.length) return;

    const validIds = new Set([...userScriptsList.map((s) => s.id), ...userParserSelectors.map((s) => s.id)]);

    // parserSettings cleanup
    let settingsDirty = false;
    for (const key of Object.keys(parserSettings)) {
      if (!key.startsWith("settings_")) continue;
      const id = key.slice("settings_".length);
      if (!validIds.has(id)) {
        logInfo(`[mainParser:settings]: Deleted Orphan Setting: ${key}`);
        if (saveTimers[key]) {
          clearTimeout(saveTimers[key]);
          delete saveTimers[key];
        }
        delete parserSettings[key];
        delete settingsCache[key];
        settingsDirty = true;
      }
    }
    if (settingsDirty) await browser.storage.local.set({ parserSettings });

    let optOutDirty = false;
    for (const id of Object.keys(globalSettingsOptOut)) {
      if (!validIds.has(id)) {
        delete globalSettingsOptOut[id];
        optOutDirty = true;
      }
    }
    if (optOutDirty) await browser.storage.local.set({ [GLOBAL_SETTINGS_OPTOUT_KEY]: globalSettingsOptOut });

    // parserEnabledState cleanup
    let enableDirty = false;
    for (const key of Object.keys(parserEnabledState)) {
      if (!key.startsWith("enable_")) continue;
      const id = key.slice("enable_".length);
      if (!validIds.has(id)) {
        logInfo(`[mainParser:settings]: Deleted Orphan Enable: ${key}`);
        delete parserEnabledState[key];
        enableDirty = true;
      }
    }
    if (enableDirty) await browser.storage.local.set({ parserEnabledState });
  } catch (e) {
    logError("[mainParser:cleanupOrphanSettingsAndEnables]: error:", e);
  }
}

const activeFetchIframeListeners = Object.create(null);

function fetchIframeData(key, iframeSelectors = null, maxDelayMs = 10000) {
  if (activeFetchIframeListeners[key]) {
    browser.runtime.onMessage.removeListener(activeFetchIframeListeners[key]);
    delete activeFetchIframeListeners[key];
  }

  return new Promise((resolve) => {
    let resolved = false;

    const cleanup = (value) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeoutId);
      browser.runtime.onMessage.removeListener(listener);
      delete activeFetchIframeListeners[key];
      resolve(value);
    };

    const timeoutId = setTimeout(() => {
      delete window.iframeDataCache?.[key];
      cleanup(undefined);
    }, maxDelayMs);

    const listener = (msg) => {
      if (msg?.type !== "IFRAME_DATA" || msg.key !== key) return;
      if (msg.data == null) return;

      const cache = (window.iframeDataCache ??= {});
      const prev = cache[key];

      let lastValidValues = { ...prev?.lastValidValues };
      if (prev?.href !== msg.href) {
        lastValidValues = {};
      }

      for (const [k, v] of Object.entries(msg.data)) {
        if (v != null && v !== "" && (typeof v !== "number" || isFinite(v))) {
          lastValidValues[k] = v;
        }
      }

      const entry = {
        ...msg.data,
        lastValidValues,
        lastValidUpdate: Date.now(),
        origin: msg.origin,
        href: msg.href,
        ...(msg.data.duration != null && isFinite(msg.data.duration)
          ? { duration: msg.data.duration }
          : lastValidValues.duration != null
            ? { duration: lastValidValues.duration }
            : {}),
        ...(msg.data.paused != null ? { playing: msg.data.paused === false } : {}),
      };
      cache[key] = entry;
      cleanup(entry);

      // Evict stale iframe cache entries so the cache cannot grow unboundedly
      // for the lifetime of the document. Iframe playback state is transient;
      // entries not refreshed within the TTL are no longer current.
      const cacheNow = Date.now();
      for (const cacheKey of Object.keys(cache)) {
        const entryTs = cache[cacheKey]?.lastValidUpdate;
        if (entryTs == null || cacheNow - entryTs > IFRAME_CACHE_MAX_AGE_MS) {
          delete cache[cacheKey];
        }
      }
    };

    activeFetchIframeListeners[key] = listener;
    browser.runtime.onMessage.addListener(listener);
    browser.runtime
      .sendMessage({
        type: "FETCH_IFRAME_DATA",
        key,
        ...(iframeSelectors ? { iframeSelectors } : {}),
      })
      .catch(() => {});
  });
}

// Global unhandled promise rejection handler
window.addEventListener("unhandledrejection", (event) => {
  if (errorFilter.shouldIgnore(event.reason)) {
    event.preventDefault();
  }
});

// Global error handler
window.addEventListener("error", (event) => {
  if (errorFilter.shouldIgnore(event.error || event.message)) {
    event.preventDefault();
  }
});

(async function init() {
  await domReady();
  await window.initParsers();

  window.__parserSystemReady = true;
  window.dispatchEvent(new Event("parser-ready"));
  window.postMessage({ type: "PARSER_READY" }, "*");
})();
