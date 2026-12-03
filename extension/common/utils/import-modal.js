// Shared import-selection modal for the user-script and parser managers.
// Per-page differences (i18n keys, empty label, SimpleBar guard, resolved key,
// and the page-specific processImport) are passed via config so each caller
// keeps its exact current behavior.
function createImportSelectionModal(config) {
  const { duplicates, newItems, existing, titleKey, newHeaderKey, newAllKey, newSkipKey, emptyLabel, guardSimpleBar, resultKey, processImport } = config;

  const activateBar = (id) => {
    if (guardSimpleBar) {
      if (typeof activateSimpleBar === "function") activateSimpleBar(id);
    } else {
      activateSimpleBar(id);
    }
  };

  const createButton = (text, onClick) => {
    const btn = document.createElement("button");
    btn.textContent = text;
    btn.className = "btn btn-action";
    if (onClick) btn.onclick = onClick;
    return btn;
  };

  const createSelectItem = (item, index, prefix, options) => {
    const wrap = document.createElement("div");
    wrap.className = "import-item";

    const label = document.createElement("span");
    label.className = "import-item-label";
    label.textContent = `${item.title || emptyLabel} (${item.domain || "unknown"})`;

    const select = document.createElement("select");
    select.id = `${prefix}_${index}`;
    options.forEach(([val, text]) => {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      select.appendChild(opt);
    });

    wrap.append(label, select);
    return wrap;
  };

  const saveUserSelection = (list, prefix) => {
    list.forEach((item, i) => {
      const sel = document.getElementById(`${prefix}_${i}`);
      if (sel) item.choice = sel.value;
    });
  };

  const applyChoiceToAll = (list, prefix, value) => {
    list.forEach((item, i) => {
      item.choice = value;
      const sel = document.getElementById(`${prefix}_${i}`);
      if (sel) sel.value = value;
    });
  };

  const createGroupButtons = (groups) => {
    const container = document.createElement("div");
    container.className = "button-group";
    groups.forEach(({ text, list, prefix, value }) => {
      const btn = createButton(text, () => {
        container.querySelectorAll("button").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        applyChoiceToAll(list, prefix, value);
      });
      container.appendChild(btn);
    });
    return container;
  };

  const showResults = (container, results) => {
    document.querySelectorAll(".section,.button-group:not(.footer-buttons),.confirm-button").forEach((el) => el.remove());
    document.querySelector(".modal h2").textContent = i18n.t("common.results");
    const ul = document.createElement("ul");
    ul.id = "importResultList";

    results.forEach((r) => {
      const li = document.createElement("li");
      li.classList.add(r.status);
      const status = document.createElement("div");
      status.textContent = `${i18n.t("userscript.export.status." + r.status)}`;
      status.classList.add("status-text");
      const title = document.createElement("div");
      title.textContent = r.title || emptyLabel;
      title.classList.add("script-title");
      const domain = document.createElement("div");
      domain.textContent = ` - ${r.domain || ""}`;
      domain.classList.add("script-domain");

      li.append(status, title, domain);
      ul.appendChild(li);
    });
    container.appendChild(ul);
    activateBar("importResultList");
  };

  return new Promise((resolve) => {
    const { modal, content } = createModal();

    const title = document.createElement("h2");
    title.textContent = i18n.t(titleKey);
    content.appendChild(title);

    const contentWrapper = document.createElement("div");
    contentWrapper.className = "modal-content-wrapper";
    contentWrapper.id = "importModalBody";
    content.appendChild(contentWrapper);

    const sections = [];

    if (duplicates.length) {
      sections.push({
        header: i18n.t("userscript.import.conflict"),
        list: duplicates,
        prefix: "dup",
        options: [
          ["overwrite", i18n.t("userscript.import.conflict.overwrite")],
          ["skip", i18n.t("button.skip")],
        ],
      });
    }

    if (newItems.length) {
      sections.push({
        header: i18n.t(newHeaderKey),
        list: newItems,
        prefix: "new",
        options: [
          ["add", i18n.t("common.add")],
          ["skip", i18n.t("button.skip")],
        ],
      });
    }

    sections.forEach((sec) => {
      const div = document.createElement("div");
      div.className = "section";
      const header = document.createElement("h4");
      header.textContent = sec.header;
      div.appendChild(header);
      sec.list.forEach((s, i) => div.appendChild(createSelectItem(s, i, sec.prefix, sec.options)));
      contentWrapper.appendChild(div);
    });

    if (duplicates.length) {
      content.appendChild(
        createGroupButtons([
          { text: i18n.t("userscript.import.conflict.overwrite.text"), list: duplicates, prefix: "dup", value: "overwrite" },
          { text: i18n.t("userscript.import.conflict.skip.text"), list: duplicates, prefix: "dup", value: "skip" },
        ]),
      );
    }
    if (newItems.length) {
      content.appendChild(
        createGroupButtons([
          { text: i18n.t(newAllKey), list: newItems, prefix: "new", value: "add" },
          { text: i18n.t(newSkipKey), list: newItems, prefix: "new", value: "skip" },
        ]),
      );
    }

    let importFinished = true;
    const resultContainer = document.createElement("div");
    resultContainer.className = "result-container";
    content.appendChild(resultContainer);

    const confirmBtn = createButton(i18n.t("userscript.import.confirm"), async () => {
      if (!importFinished) return;
      importFinished = false;
      confirmBtn.textContent = i18n.t("common.wait");
      saveUserSelection(duplicates, "dup");
      saveUserSelection(newItems, "new");
      const results = await processImport([...duplicates, ...newItems], existing);
      showResults(resultContainer, results);
      confirmBtn.textContent = i18n.t("userscript.import.confirm");
      importFinished = true;
      contentWrapper.remove();
    });
    confirmBtn.className = "btn confirm-button";

    const closeBtn = createButton(i18n.t("common.close"), () => {
      if (!importFinished) return;
      window.removeEventListener("click", onWindowClick);
      modal.remove();
      resolve({ duplicates, [resultKey]: newItems });
    });
    closeBtn.className = "btn close-btn";

    const buttonContainer = document.createElement("div");
    buttonContainer.className = "button-group footer-buttons";
    buttonContainer.append(confirmBtn, closeBtn);
    content.appendChild(buttonContainer);
    document.body.appendChild(modal);
    activateBar("importModalBody");

    // addEventListener keeps pre-existing window click handlers intact.
    const onWindowClick = (ev) => {
      if (importFinished && ev.target === modal) closeViaOutside();
    };
    const closeViaOutside = () => {
      window.removeEventListener("click", onWindowClick);
      modal.remove();
      resolve({ duplicates, [resultKey]: newItems });
    };
    window.addEventListener("click", onWindowClick);
  });
}
