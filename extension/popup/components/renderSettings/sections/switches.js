async function buildSwitches(container) {
  // History Recording
  const { historyRecordingEnabled = true } = await browser.storage.local.get("historyRecordingEnabled");

  const wrap = document.createElement("div");
  wrap.className = "settings-option";

  const label = document.createElement("label");
  label.textContent = i18n.t("settings.historyRecording");

  const toggle = document.createElement("label");
  toggle.className = "switch-label no-select";

  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = historyRecordingEnabled !== false;

  const slider = document.createElement("span");
  slider.className = "slider";

  toggle.append(input, slider);
  wrap.append(label, toggle);
  container.appendChild(wrap);

  input.addEventListener("change", async () => {
    const allowed = input.checked;
    if (!allowed) {
      const confirmed = await showConfirm("", {
        type: "warn",
        heading: i18n.t("settings.historyRecording.disableHeading"),
        body: i18n.t("settings.historyRecording.disableBody"),
        labelOk: i18n.t("common.confirm"),
        labelCancel: i18n.t("common.cancel"),
      });
      if (!confirmed) {
        input.checked = true;
        return;
      }
    }
    try {
      await browser.storage.local.set({ historyRecordingEnabled: allowed });
    } catch (err) {
      input.checked = !allowed;
      logError("[popup:settings]: Failed to save history recording switch:", err);
      await showAlert(i18n.t("common.error"), err?.message ?? "", "danger").catch(() => {});
    }
  });
}
