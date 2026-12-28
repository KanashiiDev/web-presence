function createParserEntrySettingsStore({ id, settingKey, sectionOptOut, onGlobalStateChange }) {
  const usingGlobal = {
    common: !sectionOptOut.common,
    custom: !sectionOptOut.custom,
  };

  return {
    isUsingGlobal(section) {
      return usingGlobal[section] !== false;
    },
    setUsingGlobal(section, value) {
      usingGlobal[section] = value === true;
    },
    async update(optionKey, mutate) {
      const section = getGlobalOptionSection(optionKey);
      const { parserSettings = {} } = await browser.storage.local.get("parserSettings");
      let activeOptions = parserSettings[settingKey] ?? {};
      let optOutMap = null;
      let changedSection = null;

      if (section) {
        const { globalActivitySettings, globalSettingsOptOut } = await ensureGlobalActivitySettings();
        const normalizedGlobal = normalizeGlobalActivitySettings(globalActivitySettings);
        const currentOptOutState = getGlobalSettingsOptOutState(globalSettingsOptOut[id]);
        const wasUsingGlobal = usingGlobal[section] !== false;
        const mergedOptions = {};

        for (const [key, value] of Object.entries(activeOptions)) {
          if (!Object.hasOwn(DEFAULT_PARSER_OPTIONS, key)) mergedOptions[key] = value;
        }

        for (const [key, def] of Object.entries(DEFAULT_PARSER_OPTIONS)) {
          const keySection = getGlobalOptionSection(key);
          if (keySection === section && wasUsingGlobal) {
            mergedOptions[key] = { ...normalizedGlobal[key] };
          } else if (currentOptOutState[keySection]) {
            mergedOptions[key] = activeOptions[key] ?? { ...def };
          } else {
            mergedOptions[key] = { ...normalizedGlobal[key] };
          }
        }

        activeOptions = mergedOptions;
        mutate(activeOptions, optionKey);

        const nextUsingGlobal = sectionMatchesGlobal(activeOptions, normalizedGlobal, section);
        optOutMap = setGlobalSettingsSectionOptOut(globalSettingsOptOut, id, section, !nextUsingGlobal);

        if (wasUsingGlobal !== nextUsingGlobal) {
          usingGlobal[section] = nextUsingGlobal;
          changedSection = section;
        }
      } else {
        mutate(activeOptions, optionKey);
      }

      const updates = { parserSettings: { ...parserSettings, [settingKey]: activeOptions } };
      if (optOutMap) updates[GLOBAL_SETTINGS_OPTOUT_KEY] = optOutMap;
      await browser.storage.local.set(updates);

      if (changedSection) onGlobalStateChange?.(changedSection, usingGlobal[changedSection]);
    },
  };
}

function getEntrySectionElement(optionsInner, sectionKey) {
  return Array.from(optionsInner.querySelectorAll(".options-container")).find((section) => {
    if (section.classList.contains("user")) return false;
    return sectionKey === "custom" ? section.classList.contains("custom") : !section.classList.contains("custom");
  });
}

function updateEntrySectionGlobalState(optionsInner, sectionKey, usingGlobal, addListener, onUseGlobal) {
  const section = getEntrySectionElement(optionsInner, sectionKey);
  const inner = section?.querySelector(".accordion-inner");
  if (!inner) return;

  inner.querySelectorAll(".parser-global-settings-note, .parser-use-global-settings-btn").forEach((node) => node.remove());

  if (usingGlobal) {
    inner.prepend(
      Object.assign(document.createElement("label"), {
        className: "parser-global-settings-note",
        textContent: i18n.t("parserOptions.usingGlobalSettings"),
      }),
    );
    return;
  }

  const manualNote = Object.assign(document.createElement("div"), {
    className: "parser-global-settings-note parser-global-settings-manual-note",
  });
  const manualNoteText = Object.assign(document.createElement("span"), {
    className: "parser-global-settings-note-text",
    textContent: i18n.t("parserOptions.notUsingGlobalSettings"),
  });
  const useGlobalBtn = Object.assign(document.createElement("span"), {
    className: "parser-use-global-settings-btn btn btn-sm btn-secondary",
    textContent: i18n.t("parserOptions.useGlobalSettings"),
  });
  addListener(useGlobalBtn, "click", async (e) => {
    e.stopPropagation();
    await onUseGlobal(sectionKey);
  });
  manualNote.append(manualNoteText, useGlobalBtn);
  inner.prepend(manualNote);
}

function applyGlobalOptionsToControls(container, globalOptions) {
  container.querySelectorAll("[data-option-key]").forEach((control) => {
    const option = globalOptions[control.dataset.optionKey];
    if (!option) return;

    if (control.type === "checkbox") {
      control.checked = !!option.value;
    } else if (control.tagName === "SELECT") {
      const selected = Array.isArray(option.value) ? option.value.find((item) => item.selected)?.value : option.value;
      control.value = selected ?? "";
      control.tomselect?.setValue(control.value);
    } else {
      control.value = option.value ?? "";
    }
  });
}

function getOptionComparableValue(value) {
  if (Array.isArray(value)) return value.find((item) => item.selected)?.value;
  return value;
}

function sectionMatchesGlobal(options, globalOptions, section) {
  for (const [key, option] of Object.entries(globalOptions)) {
    if (getGlobalOptionSection(key) !== section) continue;
    const current = options[key];
    if (!current || getOptionComparableValue(current.value) !== getOptionComparableValue(option.value)) return false;
  }
  return true;
}

async function buildParserEntry({
  entry,
  parserEnabledState,
  parserSettings,
  globalActivitySettings,
  globalSettingsOptOut,
  container,
  tabHostname,
  tabPath,
  addListener,
}) {
  const { id, domain, title, userAdd, userScript, storeFilePath, urlPatterns = [], authors, authorsLinks, homepage, description, tags, category, mode, locales } = entry;
  const isEnabled = parserEnabledState[`enable_${id}`] !== false;

  const wrapper = document.createElement("div");
  wrapper.className = "parser-entry";

  const favIconContainer = createFavIconElement(domain, title, homepage, addListener);

  const entryInner = Object.assign(document.createElement("span"), { className: "parser-span no-select btn-action" });
  const siteTitle = Object.assign(document.createElement("a"), {
    className: "parser-title",
    textContent: title ?? domain,
  });

  const switchLabel = createToggleSwitch(id, isEnabled, userAdd, userScript, addListener);

  const optionsContainer = Object.assign(document.createElement("div"), {
    id: `options-${id}`,
    className: "parser-options",
  });
  const optionsInner = Object.assign(document.createElement("div"), { className: "parser-options-inner" });
  optionsContainer.appendChild(optionsInner);

  // Patch defaults
  const settingKey = `settings_${id}`;
  parserSettings[settingKey] ??= {};
  const storedParserOptions = parserSettings[settingKey];
  const sectionOptOut = getGlobalSettingsOptOutState(globalSettingsOptOut[id]);
  const normalizedGlobal = normalizeGlobalActivitySettings(globalActivitySettings);
  let settingsDirty = false;

  const parserOptions = {};
  for (const [key, value] of Object.entries(storedParserOptions)) {
    if (!Object.hasOwn(DEFAULT_PARSER_OPTIONS, key)) parserOptions[key] = value;
  }
  for (const [key, def] of Object.entries(DEFAULT_PARSER_OPTIONS)) {
    const section = getGlobalOptionSection(key);
    if (sectionOptOut[section]) {
      if (storedParserOptions[key] === undefined) {
        storedParserOptions[key] = { type: def.type, value: def.value };
        parserOptions[key] = storedParserOptions[key];
        settingsDirty = true;
      } else {
        parserOptions[key] = storedParserOptions[key];
      }
    } else {
      parserOptions[key] = { ...normalizedGlobal[key] };
    }
  }

  const authorsSection = createAuthorsSection(authors, authorsLinks);
  if (authorsSection) optionsInner.appendChild(authorsSection);

  const descriptionSection = await createDescriptionSection(description, locales);
  if (descriptionSection) optionsInner.appendChild(descriptionSection);

  const categoryTagsSection = createCategoryTagsSection(entry.category ?? [], entry.tags ?? []);
  if (categoryTagsSection) optionsInner.appendChild(categoryTagsSection);

  const handleUseGlobalSettings = async (sectionKey) => {
    const { [GLOBAL_SETTINGS_OPTOUT_KEY]: currentOptOut = {}, parserSettings: currentParserSettings = {} } = await browser.storage.local.get([
      GLOBAL_SETTINGS_OPTOUT_KEY,
      "parserSettings",
    ]);
    const { globalActivitySettings: latestGlobalSettings } = await ensureGlobalActivitySettings();
    const latestGlobal = normalizeGlobalActivitySettings(latestGlobalSettings);
    const updatedOptOut = setGlobalSettingsSectionOptOut(currentOptOut, id, sectionKey, false);
    const updates = { [GLOBAL_SETTINGS_OPTOUT_KEY]: updatedOptOut };

    const storedSettings = currentParserSettings[settingKey];
    if (storedSettings && typeof storedSettings === "object") {
      const updatedSettings = { ...storedSettings };
      for (const [key, option] of Object.entries(latestGlobal)) {
        if (getGlobalOptionSection(key) !== sectionKey) continue;
        const existing = updatedSettings[key];
        updatedSettings[key] = existing && typeof existing === "object" ? { ...existing, value: option.value } : { ...option };
      }
      updates.parserSettings = { ...currentParserSettings, [settingKey]: updatedSettings };
    }

    await browser.storage.local.set(updates);

    const sectionElement = getEntrySectionElement(optionsInner, sectionKey);
    if (sectionElement) applyGlobalOptionsToControls(sectionElement, latestGlobal);
    optionStore.setUsingGlobal(sectionKey, true);
    updateEntrySectionGlobalState(optionsInner, sectionKey, true, addListener, handleUseGlobalSettings);
  };

  const optionStore = createParserEntrySettingsStore({
    id,
    settingKey,
    sectionOptOut,
    onGlobalStateChange: (sectionKey, usingGlobal) => {
      updateEntrySectionGlobalState(optionsInner, sectionKey, usingGlobal, addListener, handleUseGlobalSettings);
    },
  });

  await renderOptions(mode, optionsInner, parserOptions, settingKey, addListener, locales, optionStore);

  for (const sectionKey of ["common", "custom"]) {
    updateEntrySectionGlobalState(optionsInner, sectionKey, optionStore.isUsingGlobal(sectionKey), addListener, handleUseGlobalSettings);
  }

  await new Promise((r) => requestAnimationFrame(r));

  if (optionsInner.querySelectorAll(".parser-option").length < 1) {
    optionsInner.appendChild(
      Object.assign(document.createElement("div"), {
        className: "setup-options-message",
        textContent: i18n.t("setup.message"),
      }),
    );
  }

  entryInner.append(favIconContainer, siteTitle);
  addListener(entryInner, "click", createEntryClickHandler(container, wrapper, optionsContainer));

  if (userAdd) {
    const delBtn = createDeleteButton(id, title, domain, addListener, (updatedList) => renderList(updatedList));
    entryInner.appendChild(delBtn);

    const domains = Array.isArray(domain) ? domain : [domain];
    const domMatch = domains.some((d) => isDomainMatch(d, tabHostname));

    if (domMatch) {
      const hasMatch = urlPatterns.map(parseUrlPattern).some((re) => re.test(tabPath));

      if (hasMatch) {
        document.getElementById("openSelector").textContent = i18n.t("button.edit_site");
        document.getElementById("openSelector").dataset.i18n = "button.edit_site";
        document.getElementById("openSelector").setAttribute("editMode", true);
      } else {
        document.getElementById("openSelector").textContent = i18n.t("button.add_site");
        document.getElementById("openSelector").dataset.i18n = "button.add_site";
      }
    }
  }

  if (userAdd) {
    const gearBtn = createEditParserButton(id, addListener);
    entryInner.appendChild(gearBtn);
  }

  if (userScript && !storeFilePath) {
    const gearBtn = createEditScriptButton(id, addListener);
    entryInner.appendChild(gearBtn);
  }

  entryInner.append(switchLabel);
  wrapper.append(entryInner, optionsContainer);

  return { wrapper, settingsDirty };
}
