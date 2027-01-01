function createParserSettingsStore(settingKey) {
  return {
    async update(optionKey, mutate) {
      const { parserSettings = {} } = await browser.storage.local.get("parserSettings");
      const options = parserSettings[settingKey] ?? {};
      mutate(options, optionKey);
      await browser.storage.local.set({ parserSettings: { ...parserSettings, [settingKey]: options } });
    },
  };
}

function createGlobalActivitySettingsStore() {
  return {
    async update(optionKey, mutate) {
      const stored = await browser.storage.local.get(GLOBAL_ACTIVITY_SETTINGS_KEY);
      const options = normalizeGlobalActivitySettings(stored[GLOBAL_ACTIVITY_SETTINGS_KEY]);
      mutate(options, optionKey);
      const normalized = Object.fromEntries(Object.entries(options).map(([key, option]) => [key, { type: option.type, value: option.value }]));
      await browser.storage.local.set({ [GLOBAL_ACTIVITY_SETTINGS_KEY]: normalized });
    },
  };
}

async function renderOptions(mode, container, parserOptions, settingKey, addListener, locales, optionStore = null, accordionToggle = toggleSettingAccordion) {
  const allDefaultKeys = Object.keys(DEFAULT_PARSER_OPTIONS);
  const store = optionStore ?? createParserSettingsStore(settingKey);

  const sections = [
    {
      title: i18n.t("common.settings"),
      keys: allDefaultKeys.filter((k) => !k.startsWith("custom")),
      prefix: "",
      collapsible: mode !== "global",
    },
    {
      title: i18n.t("parserOptions.customSettings"),
      keys: allDefaultKeys.filter((k) => k.startsWith("custom")),
      prefix: "custom",
      collapsible: mode !== "global",
    },
    {
      title: i18n.t("parserOptions.otherSettings"),
      keys: Object.keys(parserOptions).filter((k) => !allDefaultKeys.includes(k)),
      prefix: "user",
      collapsible: true,
    },
  ];

  for (const { title, keys, prefix, collapsible } of sections) {
    if (!keys.length) continue;

    const section = Object.assign(document.createElement("div"), {
      className: `${prefix ? prefix + " " : ""}options-container${collapsible ? " accordion-container" : ""}`,
    });

    const header = Object.assign(document.createElement("h4"), {
      className: `${prefix ? prefix + " " : ""}options-header${collapsible ? " accordion-header" : ""}`,
    });

    const label = Object.assign(document.createElement("label"), {
      className: `${prefix ? prefix + " " : ""}options-header${collapsible ? " accordion-label" : ""}`,
      textContent: title,
    });

    const content = Object.assign(document.createElement("div"), {
      className: `${prefix ? prefix + " " : ""}options-content${collapsible ? " accordion-content close" : ""}`,
    });

    const inner = Object.assign(document.createElement("div"), { className: "accordion-inner" });

    for (const key of keys) {
      if (parserOptions[key] !== undefined) {
        await renderOption(key, mode, parserOptions[key], inner, settingKey, addListener, locales, store);
      }
    }

    content.appendChild(inner);
    section.append(header, content);
    container.appendChild(section);

    if (collapsible) {
      if (prefix === "user") container.classList.add("userscript");
      header.append(label, createSVG(svg_paths.forwardIconPaths));
      addListener(header, "click", () => accordionToggle(header, content));
    } else {
      header.append(label);
    }
  }
}

async function renderOption(key, mode, data, container, settingKey, addListener, locales, optionStore = null) {
  const store = optionStore ?? createParserSettingsStore(settingKey);
  const optionSpan = Object.assign(document.createElement("span"), { className: "parser-option" });
  const defaultMeta = DEFAULT_PARSER_OPTIONS[key];

  const resolvedLabel = await resolveLabel(defaultMeta?.label ?? data.label ?? key, locales);

  const label = Object.assign(document.createElement("label"), {
    textContent: resolvedLabel,
  });

  let input = null;

  if (data.type === "select") {
    optionSpan.classList.add("tom-select-input");
    input = document.createElement("select");
    input.dataset.optionKey = key;
    input.dataset.settingKey = settingKey;

    const values = Array.isArray(data.value) ? data.value : [];
    for (const opt of values) {
      const optEl = Object.assign(document.createElement("option"), {
        value: opt.value,
        textContent: opt.labelKey ? i18n.t(opt.labelKey) : await resolveLabel(opt.label, locales),
      });
      if (opt.selected) optEl.selected = true;
      input.appendChild(optEl);
    }

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        createTomSelect(input);
      });

      input.addEventListener("change", async () => {
        const selectedValue = input.value;
        await store.update(key, (options, optKey) => {
          const arr = Array.isArray(options[optKey]?.value) ? options[optKey].value : [];
          options[optKey] = {
            ...(options[optKey] ?? {}),
            value: arr.map((o) => ({ ...o, selected: o.value === selectedValue })),
          };
        });
      });
    });
  } else if (data.type === "checkbox") {
    const switchLabel = Object.assign(document.createElement("label"), { className: "switch-label no-select" });
    const cb = Object.assign(document.createElement("input"), { type: "checkbox", checked: !!data.value });
    cb.dataset.optionKey = key;
    cb.dataset.settingKey = settingKey;
    switchLabel.append(cb, Object.assign(document.createElement("span"), { className: "slider" }));
    input = switchLabel;

    addListener(cb, "change", async (e) => {
      const checked = e.target.checked;
      const setKey = settingKey;
      const getCheckbox = (name) => container.querySelector(`input[type="checkbox"][data-option-key="${name}"][data-setting-key="${setKey}"]`);

      await store.update(key, (options, optKey) => {
        options[optKey].value = checked;

        // At least one of showArtist / showSource must always be enabled
        if (optKey === "showArtist" && !checked && options.showSource) {
          options.showSource.value = true;
          const sibling = getCheckbox("showSource");
          if (sibling) sibling.checked = true;
        } else if (optKey === "showSource" && !checked && options.showArtist) {
          options.showArtist.value = true;
          const sibling = getCheckbox("showArtist");
          if (sibling) sibling.checked = true;
        }
      });
    });
  } else if (data.type === "text") {
    input = Object.assign(document.createElement("input"), { type: "text", value: data.value ?? "" });
    input.dataset.optionKey = key;
    input.dataset.settingKey = settingKey;

    addListener(
      input,
      "input",
      debounce(async (e) => {
        const value = e.target.value;
        await store.update(key, (options, optKey) => {
          options[optKey].value = value;
        });
      }, 300),
    );
  }

  if (input) {
    optionSpan.append(label, input);
    container.appendChild(optionSpan);
  }
}
