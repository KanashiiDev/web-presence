function closeGlobalActivitySettingsPanel() {
  document.querySelector("#globalActivityExpandableSection")?.classList.add("hidden");
  document.querySelector(".global-activity-settings-wrapper .bg-expand-btn")?.classList.remove("expanded");
}

async function buildGlobalActivitySettings(container) {
  const { globalActivitySettings } = await ensureGlobalActivitySettings();

  const sectionWrapper = document.createElement("div");
  sectionWrapper.className = "settings-option global-activity-settings-wrapper";

  const label = document.createElement("label");
  label.textContent = i18n.t("settings.globalActivitySettings");

  const toggleSpan = document.createElement("span");
  toggleSpan.className = "bg-expand-btn btn";
  toggleSpan.title = i18n.t("settings.globalActivitySettings.toggle");
  toggleSpan.appendChild(createSVG(svg_paths.gearIconPaths));

  const expandableSection = document.createElement("div");
  expandableSection.className = "global-activity expandable-section hidden";
  expandableSection.id = "globalActivityExpandableSection";

  const description = document.createElement("small");
  description.className = "settings-option-info";
  description.textContent = i18n.t("settings.globalActivitySettings.description");

  const body = document.createElement("div");
  body.className = "parser-options global-activity-options";

  const inner = document.createElement("div");
  inner.className = "parser-options-inner";
  body.appendChild(inner);
  expandableSection.append(description, body);

  const addListener = (element, event, handler) => element.addEventListener(event, handler);

  await renderOptions("global", inner, globalActivitySettings, GLOBAL_ACTIVITY_SETTINGS_KEY, addListener, undefined, createGlobalActivitySettingsStore());

  toggleSpan.addEventListener("click", async (e) => {
    e.stopPropagation();
    const isHidden = expandableSection.classList.toggle("hidden");
    toggleSpan.classList.toggle("expanded", !isHidden);
    if (!isHidden) {
      document.querySelector(".bg.expandable-section")?.classList.add("hidden");
      document.querySelector(".bg-url-wrapper .bg-expand-btn")?.classList.remove("expanded");
      closeColorsModal();
      sectionWrapper.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    await activateSimpleBar(expandableSection);
  });

  sectionWrapper.append(label, toggleSpan, expandableSection);
  container.appendChild(sectionWrapper);
}
