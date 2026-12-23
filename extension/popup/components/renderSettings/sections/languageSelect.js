const TE_LOCALE_CACHE_KEY = "translationLocaleCache";
const TE_LOCALE_CACHE_DB_NAME = "translationEditorLocaleCache";
const TE_LOCALE_CACHE_STORE_NAME = "localeCache";
const TE_LOCALE_CACHE_DB_VERSION = 1;
let _localeCacheDbPromise = null;

function _openLocaleCacheDB() {
  if (_localeCacheDbPromise) return _localeCacheDbPromise;
  _localeCacheDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(TE_LOCALE_CACHE_DB_NAME, TE_LOCALE_CACHE_DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(TE_LOCALE_CACHE_STORE_NAME)) {
        db.createObjectStore(TE_LOCALE_CACHE_STORE_NAME, { keyPath: null });
      }
    };
    req.onsuccess = (e) => {
      const db = e.target.result;
      db.onclose = () => {
        _localeCacheDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = (e) => reject(e.target.error);
    req.onblocked = () => reject(new Error("localeCache: IndexedDB blocked"));
  }).catch((err) => {
    _localeCacheDbPromise = null;
    return Promise.reject(err);
  });
  return _localeCacheDbPromise;
}

async function _localeCacheGet(key) {
  const db = await _openLocaleCacheDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TE_LOCALE_CACHE_STORE_NAME, "readonly");
    const req = tx.objectStore(TE_LOCALE_CACHE_STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadExtensionLanguages() {
  // The locales repository owns the language catalog. Its snapshot-pinned
  // copy is cached by the background; fall back to the packaged list only
  // while the first refresh is still running.
  let catalog = null;
  let publishedCodes = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    const cache = await _localeCacheGet(TE_LOCALE_CACHE_KEY);
    if (cache?.schemaVersion === 2 && cache.metadata?.content) {
      catalog = cache.metadata.content;
      publishedCodes = cache.manifest?.content?.languages || null;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!catalog) {
    const response = await fetch(browser.runtime.getURL("locales/languages.json"));
    catalog = await response.json();
  }
  const data = catalog;

  // The manifest is the authority for publication: it contains the languages
  // that crossed the coverage threshold (and keeps them after a drop). When
  // no manifest is cached yet, show the full catalog as before.
  const extensionLanguages = Object.fromEntries(
    Object.entries(data).filter(([key, lang]) => {
      if (!key || lang.extension !== true) return false;
      if (lang.published === false) return false;
      // English is the source language and is not published in the manifest.
      if (key === "en") return true;
      if (publishedCodes && !Object.prototype.hasOwnProperty.call(publishedCodes, key)) return false;
      return true;
    }),
  );

  // Ensure the source language exists, even in incomplete catalogs.
  if (!extensionLanguages.en) extensionLanguages.en = { label: "English", extension: true };
  const orderedLanguages = {
    en: extensionLanguages.en,
    ...Object.fromEntries(Object.entries(extensionLanguages).filter(([key]) => key !== "en")),
  };

  const { lang } = (await browser.storage.local.get("lang")) || {};
  const locales = [lang, navigator.languages?.[0] || navigator.language, "en"].filter(Boolean);
  const displayNames = new Intl.DisplayNames(locales, { type: "language" });

  return {
    currentLang: lang || null,
    languages: Object.entries(orderedLanguages).map(([code, value]) => ({
      code,
      label: displayNames.of(code) ?? value.label,
    })),
  };
}

const initLanguageSelect = async (container) => {
  if (!container) return;

  try {
    const { languages, currentLang } = await loadExtensionLanguages();

    const wrapper = document.createElement("div");
    wrapper.className = "settings-option";

    const label = document.createElement("label");
    label.className = "setting-label";
    label.textContent = "Language";
    label.dataset.i18n = "common.language";

    const select = document.createElement("select");
    select.id = "languageSelect";

    languages.forEach(({ code, label: languageLabel }) => {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = languageLabel;
      select.appendChild(option);
    });

    if (currentLang && languages.some((item) => item.code === currentLang)) {
      select.value = currentLang;
    }

    wrapper.append(label, select);

    container.appendChild(wrapper);

    createTomSelect(select, {
      onChange: async () => {
        await browser.storage.local.set({ lang: select.value });
        window.location.reload();
      },
    });
  } catch (err) {
    console.log("Error loading languages.json:", err);
  }
};
