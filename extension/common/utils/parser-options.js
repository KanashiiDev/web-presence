// Default Parser Options
const DEFAULT_PARSER_OPTIONS = {
  showArtist: { type: "checkbox", value: true },
  showSource: { type: "checkbox", value: true },
  showCover: { type: "checkbox", value: true },
  showTimeLeft: { type: "checkbox", value: true },
  showButtons: { type: "checkbox", value: true },
  showFavIcon: { type: "checkbox", value: false },
  saveHistory: { type: "checkbox", value: true },
  customCover: { type: "checkbox", value: false },
  customCoverUrl: { type: "text", value: "" },
  customButton1: { type: "checkbox", value: false },
  customButton1Text: { type: "text", value: "" },
  customButton1Link: { type: "text", value: "" },
  customButton2: { type: "checkbox", value: false },
  customButton2Text: { type: "text", value: "" },
  customButton2Link: { type: "text", value: "" },
  customPlaceholder: { type: "checkbox", value: false },
  customPlaceholderUrl: { type: "text", value: "" },
  statusDisplayType: {
    type: "select",
    value: [
      { value: "0", label: "Source", labelKey: "settings.statusDisplayType.source", selected: false },
      { value: "1", label: "Title", labelKey: "settings.statusDisplayType.title", selected: true },
      { value: "2", label: "Details", labelKey: "settings.statusDisplayType.details", selected: false },
    ],
  },
};

const GLOBAL_ACTIVITY_SETTINGS_KEY = "globalActivitySettings";
const GLOBAL_SETTINGS_OPTOUT_KEY = "globalSettingsOptOut";

function normalizeGlobalActivitySettings(rawSettings) {
  const normalized = Object.fromEntries(
    Object.entries(DEFAULT_PARSER_OPTIONS).map(([key, option]) => [
      key,
      {
        type: option.type,
        value: Array.isArray(option.value) ? option.value.map((item) => (item && typeof item === "object" ? { ...item } : item)) : option.value,
      },
    ]),
  );

  if (!rawSettings || typeof rawSettings !== "object") return normalized;

  for (const [key, option] of Object.entries(normalized)) {
    const stored = rawSettings[key];
    if (stored && typeof stored === "object" && "value" in stored) {
      option.value = Array.isArray(stored.value) ? stored.value.map((item) => (item && typeof item === "object" ? { ...item } : item)) : stored.value;
    }
  }

  return normalized;
}

function getOptionComparableValue(value) {
  if (Array.isArray(value)) return value.find((item) => item.selected)?.value;
  return value;
}

function getGlobalOptionSection(key) {
  if (!Object.hasOwn(DEFAULT_PARSER_OPTIONS, key)) return null;
  return key.startsWith("custom") ? "custom" : "common";
}

function getGlobalSettingsOptOutState(value) {
  if (value === true) return { common: true, custom: true };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { common: value.common === true, custom: value.custom === true };
  }
  return { common: false, custom: false };
}

function setGlobalSettingsSectionOptOut(optOutMap, id, section, optedOut) {
  const updated = { ...(optOutMap && typeof optOutMap === "object" && !Array.isArray(optOutMap) ? optOutMap : {}) };
  const state = getGlobalSettingsOptOutState(updated[id]);
  state[section] = optedOut === true;
  if (state.common || state.custom) {
    updated[id] = { common: state.common, custom: state.custom };
  } else {
    delete updated[id];
  }
  return updated;
}

async function removeGlobalSettingsStateForParser(id) {
  if (!id) return;

  const { [GLOBAL_SETTINGS_OPTOUT_KEY]: globalSettingsOptOut } = await browser.storage.local.get(GLOBAL_SETTINGS_OPTOUT_KEY);
  if (!globalSettingsOptOut || typeof globalSettingsOptOut !== "object" || !Object.hasOwn(globalSettingsOptOut, id)) return;

  delete globalSettingsOptOut[id];
  await browser.storage.local.set({ [GLOBAL_SETTINGS_OPTOUT_KEY]: globalSettingsOptOut });
}

async function ensureGlobalActivitySettings() {
  const stored = await browser.storage.local.get([GLOBAL_ACTIVITY_SETTINGS_KEY, GLOBAL_SETTINGS_OPTOUT_KEY, "parserSettings", "statusDisplayType"]);
  const rawGlobal = stored[GLOBAL_ACTIVITY_SETTINGS_KEY];
  const hasGlobalSettings = rawGlobal !== undefined;
  const globalActivitySettings = normalizeGlobalActivitySettings(rawGlobal);
  const legacyStatusDisplayType = stored.statusDisplayType;
  const hasStoredStatusDisplayType =
    rawGlobal &&
    typeof rawGlobal === "object" &&
    rawGlobal.statusDisplayType &&
    typeof rawGlobal.statusDisplayType === "object" &&
    "value" in rawGlobal.statusDisplayType;
  const rawOptOut = stored[GLOBAL_SETTINGS_OPTOUT_KEY];
  const globalSettingsOptOut = rawOptOut && typeof rawOptOut === "object" && !Array.isArray(rawOptOut) ? { ...rawOptOut } : {};
  let optOutDirty = !rawOptOut || typeof rawOptOut !== "object" || Array.isArray(rawOptOut);
  let globalSettingsDirty = false;
  let updatedParserSettings = null;

  if (!hasStoredStatusDisplayType && legacyStatusDisplayType !== undefined) {
    const statusOption = globalActivitySettings.statusDisplayType;
    const values = Array.isArray(statusOption?.value) ? statusOption.value : [];
    const legacyValue = String(legacyStatusDisplayType);
    const migratedStatusOption = values.some((item) => item.value === legacyValue)
      ? {
          ...statusOption,
          value: values.map((item) => ({ ...item, selected: item.value === legacyValue })),
        }
      : null;

    if (migratedStatusOption) {
      globalActivitySettings.statusDisplayType = migratedStatusOption;
      globalSettingsDirty = true;

      if (stored.parserSettings && typeof stored.parserSettings === "object") {
        for (const [settingKey, entrySettings] of Object.entries(stored.parserSettings)) {
          if (!settingKey.startsWith("settings_") || !entrySettings || typeof entrySettings !== "object" || entrySettings.statusDisplayType) continue;
          const id = settingKey.slice("settings_".length);
          const optOutState = getGlobalSettingsOptOutState(globalSettingsOptOut[id]);
          if (!optOutState.common) continue;
          if (!updatedParserSettings) updatedParserSettings = { ...stored.parserSettings };
          updatedParserSettings[settingKey] = {
            ...entrySettings,
            statusDisplayType: {
              ...migratedStatusOption,
              value: migratedStatusOption.value.map((item) => ({ ...item })),
            },
          };
        }
      }
    }
  }

  if (!hasGlobalSettings) {
    const parserSettings = stored.parserSettings;
    if (parserSettings && typeof parserSettings === "object") {
      for (const [settingKey, entrySettings] of Object.entries(parserSettings)) {
        if (!settingKey.startsWith("settings_") || !entrySettings || typeof entrySettings !== "object") continue;
        const id = settingKey.slice("settings_".length);
        const optOutState = getGlobalSettingsOptOutState(globalSettingsOptOut[id]);
        let changed = false;

        for (const [key, option] of Object.entries(DEFAULT_PARSER_OPTIONS)) {
          const section = getGlobalOptionSection(key);
          if (!section || optOutState[section]) continue;
          const storedOption = entrySettings[key];
          if (storedOption && typeof storedOption === "object" && getOptionComparableValue(storedOption.value) !== getOptionComparableValue(option.value)) {
            optOutState[section] = true;
            changed = true;
          }
        }

        if (changed) {
          globalSettingsOptOut[id] = optOutState.common && optOutState.custom ? true : { common: optOutState.common, custom: optOutState.custom };
          optOutDirty = true;
        }
      }
    }
  }

  const updates = {};
  if (!hasGlobalSettings || globalSettingsDirty) updates[GLOBAL_ACTIVITY_SETTINGS_KEY] = globalActivitySettings;
  if (optOutDirty) updates[GLOBAL_SETTINGS_OPTOUT_KEY] = globalSettingsOptOut;
  if (updatedParserSettings) updates.parserSettings = updatedParserSettings;
  if (Object.keys(updates).length) await browser.storage.local.set(updates);

  if (legacyStatusDisplayType !== undefined) await browser.storage.local.remove("statusDisplayType");

  return { globalActivitySettings, globalSettingsOptOut };
}

function applyParserOptionLabels() {
  for (const key of Object.keys(DEFAULT_PARSER_OPTIONS)) {
    DEFAULT_PARSER_OPTIONS[key].label = i18n.t(`parserOptions.${key}`);
  }
}
