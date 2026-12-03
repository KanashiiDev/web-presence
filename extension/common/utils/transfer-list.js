// Shared mechanics for the priority and lastfm transfer-list controllers.
// The two pages differ only in zone element ids, the state object, the row
// identity key, the member-zone key, and i18n strings; those are passed in.

function applyTransferSearch(zone, state, { emptyKey, noResultsKey, barIds }) {
  if (!zone) return;

  zone.querySelector(".empty-state")?.remove();

  const query = (state.searchQuery || "").toLowerCase().trim();
  const rows = zone.querySelectorAll(".priority-item");
  let visibleCount = 0;

  for (const row of rows) {
    const show = !query || row.dataset.searchText.includes(query);
    row.style.display = show ? "" : "none";
    if (show) visibleCount++;
  }

  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = i18n.t(emptyKey);
    zone.appendChild(empty);
  } else if (visibleCount === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = i18n.t(noResultsKey);
    zone.appendChild(empty);
  }
  activateSimpleBar(barIds);
}

function wireTransferDragEvents(row, { getZones, state, rowKey, memberKey, commit }) {
  const zones = getZones();
  const memberZone = zones[memberKey];

  const finishDrag = () => {
    const dragRow = state.dragRow;
    if (!dragRow) return;
    state.dragRow = null;
    dragRow.classList.remove("dragging");
    commit();
  };

  row.addEventListener("dragstart", (e) => {
    state.dragRow = row;
    row.classList.add("dragging");
    // A row leaving the member zone frees the dropzone hint during the preview
    memberZone.querySelector(".empty-state")?.remove();
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", row.dataset[rowKey]);
  });

  row.addEventListener("dragover", (e) => {
    const dragRow = state.dragRow;
    if (!dragRow || dragRow === row) return;
    e.preventDefault();
    e.stopPropagation();

    const zone = row.parentElement;
    // Reordering inside the source zone is meaningless - members only
    if (zone === zones.source && dragRow.parentElement === zones.source) return;

    const rect = row.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    zone.insertBefore(dragRow, after ? row.nextSibling : row);
  });

  row.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    finishDrag();
  });

  row.addEventListener("dragend", () => finishDrag());
}

function initTransferZoneDropTargets({ getZones, state, memberKey, commit }) {
  const zones = getZones();
  if (!zones.source || !zones[memberKey]) return;

  for (const zone of [zones.source, zones[memberKey]]) {
    zone.addEventListener("dragover", (e) => {
      const dragRow = state.dragRow;
      if (!dragRow) return;
      e.preventDefault();

      // Hovering the empty area of the member zone appends the row last
      if (zone === zones[memberKey] && dragRow.parentElement !== zones[memberKey]) {
        const content = zones[memberKey].querySelector(".simplebar-content");
        (content ?? zones[memberKey]).appendChild(dragRow);
      }
    });

    zone.addEventListener("drop", (e) => {
      if (!state.dragRow) return;
      e.preventDefault();
      const dragRow = state.dragRow;
      state.dragRow = null;
      dragRow.classList.remove("dragging");
      commit();
    });
  }
}
