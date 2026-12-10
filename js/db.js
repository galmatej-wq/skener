// Uloženie dokumentov v prehliadači (IndexedDB). Dáta neopúšťajú zariadenie.

const DB_NAME = 'skener';
const STORE = 'docs';
export const RETENTION_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function saveDoc(doc) {
  doc.updated = Date.now();
  return tx('readwrite', (s) => reqP(s.put(doc)));
}

export function getDoc(id) {
  return tx('readonly', (s) => reqP(s.get(id)));
}

export function deleteDoc(id) {
  return tx('readwrite', (s) => reqP(s.delete(id)));
}

export async function listDocs() {
  const all = await tx('readonly', (s) => reqP(s.getAll()));
  return (all || []).sort((a, b) => b.updated - a.updated);
}

/** Zmaže dokumenty, ktoré neboli upravené viac ako RETENTION_DAYS dní. */
export async function purgeOld() {
  const limit = Date.now() - RETENTION_DAYS * DAY;
  const all = await listDocs();
  const old = all.filter((d) => (d.updated || d.created) < limit || !d.pages || d.pages.length === 0);
  for (const d of old) await deleteDoc(d.id);
  return old.length;
}

export function daysLeft(doc) {
  const expires = (doc.updated || doc.created) + RETENTION_DAYS * DAY;
  return Math.max(0, Math.ceil((expires - Date.now()) / DAY));
}
