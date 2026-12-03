// Manager sidebar resizer + width persistence shared by userScriptManager and
// selectorParserManager. restoreWidth also pins style.width (not just flexBasis)
// when restoring, matching each page's existing behavior.

function initSidebarResizer({ onSave } = {}) {
  const resizer = document.querySelector(".usm-resizer");
  const sidebar = document.querySelector(".usm-sidebar");
  if (!resizer || !sidebar) return;

  let startX = 0;
  let startWidth = 0;
  const onMove = (e) => {
    const width = startWidth + (e.clientX - startX);
    sidebar.style.flexBasis = `${Math.round(Math.min(Math.max(width, 220), 520))}px`;
  };
  const onUp = () => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    onSave();
  };
  resizer.addEventListener("mousedown", (e) => {
    if (sidebar.classList.contains("collapsed")) return;
    e.preventDefault();
    startX = e.clientX;
    startWidth = sidebar.getBoundingClientRect().width;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

async function saveSidebarWidthToStorage(storageKey) {
  const sidebar = document.querySelector(".usm-sidebar");
  if (!sidebar || sidebar.classList.contains("collapsed")) return;
  const width = sidebar.getBoundingClientRect().width;
  try {
    await browser.storage.local.set({ [storageKey]: width });
  } catch (_) {}
}

async function restoreSidebarWidthFromStorage(storageKey, restoreWidth) {
  try {
    const data = await browser.storage.local.get(storageKey);
    const saved = data[storageKey];
    const sidebar = document.querySelector(".usm-sidebar");
    if (sidebar && saved) {
      const clamped = Math.round(Math.min(Math.max(saved, 220), 520));
      sidebar.style.flexBasis = `${clamped}px`;
      if (restoreWidth) sidebar.style.width = `${clamped}px`;
    }
  } catch (_) {}
}
