const parseIgnoreSelector = (selector) => {
  const flags = { ignore: [], only: null, strip: null, parent: null, closest: null, attr: null };
  let cleanSelector = "";
  let quote = null;

  const tokenEnd = (text, start) => {
    let innerQuote = null;
    for (let i = start + 1; i < text.length; i++) {
      const ch = text[i];
      if (innerQuote) {
        if (ch === innerQuote && text[i - 1] !== "\\") innerQuote = null;
      } else if (ch === "'" || ch === '"') {
        innerQuote = ch;
      } else if (ch === "]") {
        return i;
      }
    }
    return -1;
  };

  for (let i = 0; i < selector.length;) {
    const ch = selector[i];
    if (quote) {
      cleanSelector += ch;
      if (ch === quote && selector[i - 1] !== "\\") quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cleanSelector += ch;
      i++;
      continue;
    }
    if (ch === "[") {
      const end = tokenEnd(selector, i);
      if (end !== -1) {
        const token = selector.slice(i, end + 1);
        const named = token.match(/^\[(ignore|only|strip|closest|attr)=['"]([^'"]*)['"]\]$/);
        const parent = token.match(/^\[parent(?:=(?:['"]?(\d+)['"]?))?\]$/);
        if (named) {
          if (named[1] === "ignore") flags.ignore.push(named[2]);
          else if (flags[named[1]] === null) flags[named[1]] = named[2];
          i = end + 1;
          continue;
        }
        if (parent) {
          if (flags.parent === null) flags.parent = parseInt(parent[1] ?? "1", 10);
          i = end + 1;
          continue;
        }
      }
    }
    cleanSelector += ch;
    i++;
  }

  return {
    cleanSelector: cleanSelector.trim(),
    ignoreSelector: flags.ignore.length ? flags.ignore.join(",") : null,
    onlySelector: flags.only,
    stripPattern: flags.strip,
    parentLevel: flags.parent ?? 0,
    closestSelector: flags.closest,
    attr: flags.attr,
  };
};

function cloneWithoutIgnored(elem, ignoreSelector) {
  const clone = elem.cloneNode(true);
  try {
    clone.querySelectorAll(ignoreSelector).forEach((el) => el.remove());
  } catch (_) {}
  return clone;
}

// Climbs [parent] levels, then applies [closest] and [only]. Returns null when the parent chain runs out.
function resolveTarget(elem, { onlySelector, parentLevel, closestSelector }) {
  let el = elem;
  if (parentLevel) {
    for (let i = 0; i < parentLevel; i++) el = el?.parentElement;
    if (!el) return null;
  }
  if (closestSelector) {
    el = el.closest?.(closestSelector) ?? null;
    if (!el) return null;
  }
  if (onlySelector) {
    const onlyEl = el.querySelector(onlySelector);
    if (onlyEl) el = onlyEl;
  }
  return el;
}

// Reads text / attribute from one element and applies flags plus transform.
function extractText(elem, parsed, { attr = null, transform = null } = {}) {
  const el = resolveTarget(elem, parsed);
  if (!el) return "";

  const targetAttr = parsed.attr ?? attr;
  const target = parsed.ignoreSelector && !targetAttr ? cloneWithoutIgnored(el, parsed.ignoreSelector) : el;

  let val = targetAttr ? el.getAttribute(targetAttr) : target.textContent;
  if (!val) return "";

  val = applyStrip(val.trim(), parsed.stripPattern);
  if (!val) return "";

  if (transform) {
    try {
      val = transform(val);
      if (!val) return "";
    } catch (_) {
      return "";
    }
  }

  return val;
}

/**
 * Selects the element, takes the desired Attribute (or TextContent), then applies optional operations.
 * @param {string} selector - CSS selector (supports [ignore], [only], [strip], [parent], [closest], [attr] extensions)
 * @param {object} options - Optional Parameters
 *    - attr: String, Element Attribute Name (eg "href", "title", "src")
 *    - transform: Function, function that will be processed on the string received
 *    - root: Element or Document, Search Root (default: document)
 * @returns {string} - processed string or empty string
 */
function getText(selector, options = {}) {
  if (!selector) return "";
  const { attr = null, transform = null, root = document } = options;
  const parsed = parseIgnoreSelector(selector);

  let elem = null;
  try {
    elem = querySelectorDeep(parsed.cleanSelector, root);
  } catch (_) {}
  if (!elem) return "";

  return extractText(elem, parsed, { attr, transform });
}

/**
 * Gets text/attributes from ALL matching elements (same selector syntax and options as getText)
 * @param {string} selector - CSS selector
 * @param {object} options - Same as getText options
 * @returns {string[]} - Array of processed strings
 */
function getTextAll(selector, options = {}) {
  if (!selector) return [];
  const { attr = null, transform = null, root = document } = options;
  const parsed = parseIgnoreSelector(selector);

  let elems = [];
  try {
    elems = querySelectorDeep(parsed.cleanSelector, root, true);
  } catch (_) {}

  return elems.map((el) => extractText(el, parsed, { attr, transform })).filter((val) => val !== "");
}

function isValidSelectorUrl(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Reject strings that are valid CSS selectors.
  // CSS selectors like "img.song-image" or "div.song .lazyloaded"
  // can be misparsed as URLs (e.g. https://img.song-image/).
  try {
    document.querySelector(trimmed);
    return null;
  } catch (_) {}

  const hasProtocol = trimmed.startsWith("http://") || trimmed.startsWith("https://");
  const candidate = hasProtocol ? trimmed : "https://" + trimmed;

  try {
    const url = new URL(candidate);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }

    const hostname = url.hostname;
    if (!hostname.includes(".") || hostname.startsWith(".") || hostname.endsWith(".")) {
      return null;
    }

    return url.href;
  } catch (_) {
    return null;
  }
}

// Finds the image URL of one element: [attr] first when given, then <img> itself, background-image, and the first child <img>.
function imageFromElement(elem, ignoreSelector = null, attr = null) {
  if (attr) {
    const value = elem.getAttribute?.(attr);
    if (value) return value;
  }

  // Priority: element directly <img>
  if (elem.tagName.toLowerCase() === "img" && elem.src) return elem.src;

  // Alternative: background-image
  const bgImage = getComputedStyle(elem).backgroundImage;
  if (bgImage && bgImage !== "none") {
    const match = bgImage.match(/url\(["']?(https?[^"')]+)["']?\)/);
    if (match) return match[1];
  }

  // Alternative: check for <img> inside
  const childImgs = Array.from(elem.querySelectorAll("img[src]"));
  const filtered = ignoreSelector ? childImgs.filter((img) => !img.matches(ignoreSelector) && !img.closest(ignoreSelector)) : childImgs;
  return filtered[0]?.src || null;
}

/**
 * Retrieves image URL from element matching selector.
 *
 * @param {string} selector - CSS selector to find the image element.
 * @param {Document|Element} [root=document] - Root element for querySelector.
 * @returns {string|null} Image URL or null if not found.
 */
function getImage(selector, root = document) {
  if (!selector) return null;

  // If a plain URL is entered, return it directly
  const directUrl = isValidSelectorUrl(selector);
  if (directUrl) return directUrl;

  const parsed = parseIgnoreSelector(selector);

  let elem = null;
  try {
    elem = querySelectorDeep(parsed.cleanSelector, root);
  } catch (_) {}
  if (!elem) return null;

  const target = resolveTarget(elem, parsed);
  if (!target) return null;

  return imageFromElement(target, parsed.ignoreSelector, parsed.attr);
}

/**
 * Gets image URLs from ALL matching elements
 * @param {string} selector - CSS selector
 * @param {Document|Element} root - Search root
 * @returns {string[]} - Array of image URLs
 */
function getImageAll(selector, root = document) {
  if (!selector) return [];

  const directUrl = isValidSelectorUrl(selector);
  if (directUrl) return [directUrl];

  const parsed = parseIgnoreSelector(selector);

  let elems = [];
  try {
    elems = querySelectorDeep(parsed.cleanSelector, root, true);
  } catch (_) {}

  return elems
    .map((el) => resolveTarget(el, parsed))
    .filter(Boolean)
    .map((el) => imageFromElement(el, parsed.ignoreSelector, parsed.attr))
    .filter(Boolean);
}

/**
 * Returns true if selector contains a class token that ends with "_" or "-".
 * Indicates a CSS Modules–style prefix class.
 */
function isPartialClassSelector(selector) {
  // Match ".class_" or ".class-" followed by a selector boundary or end
  return /\.([^\s.#\[>~+:]+[_-])(?=[\s>~+\[:#.)]|$)/.test(selector);
}

// Deep query selector that traverses shadow DOMs
function querySelectorDeep(selector, root = document, all = false) {
  const walk = (r, matcher) => {
    const acc = [];
    let hit = [];
    try {
      hit = matcher(r);
    } catch (_) {}
    if (hit.length) {
      if (!all) return [hit[0]];
      acc.push(...hit);
    }
    for (const el of r.querySelectorAll("*")) {
      if (!el.shadowRoot) continue;
      const sub = walk(el.shadowRoot, matcher);
      if (sub.length) {
        if (!all) return [sub[0]];
        acc.push(...sub);
      }
    }
    return acc;
  };
  let found = walk(root, (r) => Array.from(r.querySelectorAll(selector)));
  if (!found.length && isPartialClassSelector(selector)) found = walk(root, (r) => queryWithPartialClass(selector, r));
  return all ? found : (found[0] ?? null);
}

// Rendered area of an element, or 0 when it has no box.
function getRectArea(el) {
  const r = el?.getBoundingClientRect?.();
  return r ? r.width * r.height : 0;
}

// True when an element is not visibly rendered (display/visibility/opacity/zero box/offscreen).
function isHiddenEl(el) {
  if (!el) return true;

  const style = window.getComputedStyle(el);

  if (style.display === "none" || style.visibility === "hidden") return true;
  if (parseFloat(style.opacity) === 0) return true;

  const rect = el.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return true;
  if (rect.bottom < -100 || rect.right < -100) return true;

  return false;
}
