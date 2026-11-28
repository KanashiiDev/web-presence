const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../../extension/common/utils/dom-query.js"), "utf8");

function loadDomQuery() {
  const sandbox = {
    document: { querySelector: () => null },
    getComputedStyle: () => ({ backgroundImage: "none" }),
    applyStrip: (value) => value,
  };
  vm.runInNewContext(`${source}\nglobalThis.__api = { parseIgnoreSelector, resolveTarget, extractText, imageFromElement };`, sandbox);
  return sandbox.__api;
}

const validationSource = fs.readFileSync(path.join(__dirname, "../../../extension/common/utils/selector-validation.js"), "utf8");
const domainSource = fs.readFileSync(path.join(__dirname, "../../../extension/common/utils/domain-validation.js"), "utf8");

const { parseIgnoreSelector, resolveTarget, extractText, imageFromElement } = loadDomQuery();

test("parses single flags with both quote styles", () => {
  const parsed = parseIgnoreSelector(".title[ignore='.feat'][only=\".name\"][strip='/^x/'][parent=\"2\"]");
  assert.equal(parsed.cleanSelector, ".title");
  assert.equal(parsed.ignoreSelector, ".feat");
  assert.equal(parsed.onlySelector, ".name");
  assert.equal(parsed.stripPattern, "/^x/");
  assert.equal(parsed.parentLevel, 2);
  assert.equal(parsed.closestSelector, null);
  assert.equal(parsed.attr, null);
});

test("removes all chained flags, accumulates ignore and keeps the first singular value", () => {
  const parsed = parseIgnoreSelector(".title[only='.a'][only='.b'][strip='A'][strip='B'][parent][parent='2'][ignore='.x'][ignore='.y']");
  assert.equal(parsed.cleanSelector, ".title");
  assert.equal(parsed.onlySelector, ".a");
  assert.equal(parsed.stripPattern, "A");
  assert.equal(parsed.parentLevel, 1);
  assert.equal(parsed.ignoreSelector, ".x,.y");
});

test("leaves malformed flag tokens in the selector instead of silently changing it", () => {
  const parsed = parseIgnoreSelector(".title[parent='-1'][only][close]");
  assert.equal(parsed.cleanSelector, ".title[parent='-1'][only][close]");
  assert.equal(parsed.parentLevel, 0);
  assert.equal(parsed.onlySelector, null);
});

test("does not read flags inside quoted attribute values", () => {
  const selector = "[data-title='x[parent]'][data-x=\"y[only='.a']\"]";
  const parsed = parseIgnoreSelector(selector);
  assert.equal(parsed.cleanSelector, selector);
  assert.equal(parsed.parentLevel, 0);
  assert.equal(parsed.onlySelector, null);
});

test("resolves parent before only and returns null when the parent chain runs out", () => {
  const inner = { textContent: "Inner" };
  const parent = { querySelector: (selector) => (selector === ".label" ? inner : null) };
  const matched = { parentElement: parent };

  assert.equal(resolveTarget(matched, parseIgnoreSelector("[parent='1'][only='.label']")), inner);
  assert.equal(resolveTarget({ parentElement: null }, parseIgnoreSelector("[parent='2']")), null);
});

test("closest narrows to the nearest matching ancestor and attr reads from the resolved element", () => {
  const target = {
    closest: (selector) => (selector === ".card" ? target : null),
    getAttribute: (name) => (name === "aria-label" ? "Play" : null),
  };
  const parsed = parseIgnoreSelector(".item[closest='.card'][attr='aria-label']");

  assert.equal(extractText(target, parsed), "Play");
});

test("ignore is skipped when an attribute is read", () => {
  const target = {
    getAttribute: (name) => (name === "title" ? "Full title" : null),
    cloneNode: () => {
      throw new Error("clone is not expected for attributes");
    },
  };
  const parsed = parseIgnoreSelector(".item[ignore='.bad'][attr='title']");

  assert.equal(extractText(target, parsed), "Full title");
});

test("attr supplies the image URL instead of the default search order", () => {
  const target = {
    tagName: "DIV",
    getAttribute: (name) => (name === "data-src" ? "https://cdn.example/cover.jpg" : null),
    querySelectorAll: () => {
      throw new Error("child images are not expected");
    },
  };

  assert.equal(imageFromElement(target, null, "data-src"), "https://cdn.example/cover.jpg");
});

test("validation strips flags before checking CSS syntax and rejects malformed strip patterns", () => {
  const sandbox = {
    document: {
      createDocumentFragment: () => ({
        querySelector: (selector) => {
          if (selector.includes("[only=")) throw new Error("flags are not CSS");
          return null;
        },
      }),
    },
    URL,
  };
  vm.runInNewContext(`${source}\n${validationSource}\nglobalThis.__api = { validateSelectorFlags, validateSelectorConfig };`, sandbox);
  const { validateSelectorFlags, validateSelectorConfig } = sandbox.__api;

  assert.equal(validateSelectorFlags(".title[only='.name']"), true);
  assert.equal(validateSelectorFlags(".title[strip='/[/']"), false);
  assert.equal(validateSelectorConfig({ title: "Song", artist: ".title[only='.name']" }).ok, true);
});

test("getSafeHref reads the attribute named by the attr flag", () => {
  const sandbox = { location: { origin: "https://example.com" }, URL, isValidUrl: (value) => String(value).startsWith("https://") };
  vm.runInNewContext(`${domainSource}\nglobalThis.__api = { getSafeHref };`, sandbox);
  const { getSafeHref } = sandbox.__api;
  const target = { getAttribute: (name) => (name === "data-url" ? "https://cdn.example/page" : null) };

  assert.equal(
    getSafeHref(() => target, "link", "https://fallback.example", "data-url"),
    "https://cdn.example/page",
  );
  assert.equal(
    getSafeHref(() => target, "link", "https://fallback.example"),
    "https://fallback.example/",
  );
});
