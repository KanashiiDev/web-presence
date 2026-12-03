// Builds the shared filter-search-bar (input + reset button) inside a container.
// Returns { input, resetBtn } or null when a bar already exists; callers wire events.
function createSearchBar(container, placeholderKey, resetIconPaths = svg_paths.crossIconPaths) {
  if (container.querySelector(".filter-search-bar")) return null;

  const searchBar = document.createElement("div");
  searchBar.className = "filter-search-bar";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "input filter-search-input";
  input.placeholder = i18n.t(placeholderKey);

  const resetBtn = document.createElement("button");
  resetBtn.className = "filter-search-reset";
  resetBtn.title = i18n.t("common.reset");
  resetBtn.style.display = "none";
  resetBtn.appendChild(createSVG(resetIconPaths));

  searchBar.append(input, resetBtn);
  container.appendChild(searchBar);
  return { input, resetBtn };
}
