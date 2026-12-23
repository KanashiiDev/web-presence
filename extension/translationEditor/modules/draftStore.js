const TE_DRAFT_DB_NAME = "translationEditorDrafts";
const TE_DRAFT_STORE_NAME = "drafts";
const TE_DRAFT_DB_VERSION = 1;
const TE_DRAFT_STORAGE_PREFIX = "translationDrafts:";
const TE_LEGACY_DRAFT_KEY = "translationDrafts";
let teDraftMigration = null;
let _draftDbPromise = null;

function teDraftKey(lang, file) {
  return `${teNormalizeLang(lang)}/${file}`;
}

function teDraftStorageKey(lang, file) {
  return `${TE_DRAFT_STORAGE_PREFIX}${teDraftKey(lang, file)}`;
}

function teParseDraftKey(key) {
  const separator = key.indexOf("/");
  if (separator < 0) return null;
  return { lang: key.slice(0, separator), file: key.slice(separator + 1) };
}

function _openDraftDB() {
  if (_draftDbPromise) return _draftDbPromise;
  _draftDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(TE_DRAFT_DB_NAME, TE_DRAFT_DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(TE_DRAFT_STORE_NAME)) {
        db.createObjectStore(TE_DRAFT_STORE_NAME, { keyPath: null });
      }
    };
    req.onsuccess = (e) => {
      const db = e.target.result;
      db.onclose = () => {
        _draftDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = (e) => reject(e.target.error);
    req.onblocked = () => reject(new Error("draftStore: IndexedDB blocked"));
  }).catch((err) => {
    _draftDbPromise = null;
    return Promise.reject(err);
  });
  return _draftDbPromise;
}

async function teMigrateLegacyDrafts() {
  if (!teDraftMigration) {
    teDraftMigration = (async () => {
      // TranslationEditor is not a public system yet; no legacy migration needed.
    })();
  }
  return teDraftMigration;
}

async function teLoadDraft(lang, file) {
  await teMigrateLegacyDrafts();
  const key = teDraftStorageKey(lang, file);
  const db = await _openDraftDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TE_DRAFT_STORE_NAME, "readonly");
    const req = tx.objectStore(TE_DRAFT_STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function teLoadAllDrafts() {
  await teMigrateLegacyDrafts();
  const db = await _openDraftDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TE_DRAFT_STORE_NAME, "readonly");
    const store = tx.objectStore(TE_DRAFT_STORE_NAME);
    const keysReq = store.getAllKeys();
    const valsReq = store.getAll();
    let keys;
    let vals;
    const tryResolve = () => {
      if (keys === undefined || vals === undefined) return;
      const drafts = {};
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const value = vals[i];
        if (typeof key === "string" && key.startsWith(TE_DRAFT_STORAGE_PREFIX) && value && typeof value === "object") {
          drafts[key.slice(TE_DRAFT_STORAGE_PREFIX.length)] = value;
        }
      }
      resolve(drafts);
    };
    keysReq.onsuccess = () => {
      keys = keysReq.result;
      tryResolve();
    };
    valsReq.onsuccess = () => {
      vals = valsReq.result;
      tryResolve();
    };
    keysReq.onerror = valsReq.onerror = () => reject(keysReq.error ?? valsReq.error);
  });
}

async function teSaveDraft(lang, file, entries) {
  await teMigrateLegacyDrafts();
  const key = teDraftStorageKey(lang, file);
  const db = await _openDraftDB();
  const previous = (await teLoadDraft(lang, file)) || {};
  if (!Object.keys(entries).length) {
    if (previous.status !== "submitted") {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(TE_DRAFT_STORE_NAME, "readwrite");
        const req = tx.objectStore(TE_DRAFT_STORE_NAME).delete(key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    }
    return;
  }
  const changed = !previous.entries || JSON.stringify(previous.entries) !== JSON.stringify(entries);
  const draft = {
    ...previous,
    ...(changed ? { status: "draft", prUrl: "", prNumber: null, warning: null, warningKeys: [] } : {}),
    updatedAt: new Date().toISOString(),
    entries,
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(TE_DRAFT_STORE_NAME, "readwrite");
    const req = tx.objectStore(TE_DRAFT_STORE_NAME).put(draft, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function teUpdateDraft(lang, file, patch) {
  await teMigrateLegacyDrafts();
  const key = teDraftStorageKey(lang, file);
  const db = await _openDraftDB();
  const previous = await teLoadDraft(lang, file);
  if (!previous) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(TE_DRAFT_STORE_NAME, "readwrite");
    const req = tx.objectStore(TE_DRAFT_STORE_NAME).put({ ...previous, ...patch, updatedAt: new Date().toISOString() }, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function teClearDraft(lang, file) {
  await teMigrateLegacyDrafts();
  const key = teDraftStorageKey(lang, file);
  const db = await _openDraftDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(TE_DRAFT_STORE_NAME, "readwrite");
    const req = tx.objectStore(TE_DRAFT_STORE_NAME).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
