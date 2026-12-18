const DB_NAME = 'QuietCamDB';
const DB_VERSION = 2;
const STORE_NAME = 'media';
const BLOB_STORE_NAME = 'media_blobs';

let dbPromise = null;

/**
 * トランザクション失敗時のエラー。容量超過（QuotaExceededError）では abort だけが届くので、
 * onabort でも必ず reject して保存キューが止まらないようにする。
 */
function txFailure(tx) {
  const err = tx.error;
  if (err && err.name === 'QuotaExceededError') {
    const e = new Error('端末の空き容量が足りないため保存できませんでした。不要な写真・動画を削除してください');
    e.name = 'QuotaExceededError';
    return e;
  }
  return err || new Error('保存処理が中断されました');
}

export function initDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(BLOB_STORE_NAME)) {
        db.createObjectStore(BLOB_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

export async function saveMediaItem(record) {
  const db = await initDB();
  const { blob, ...rest } = record;
  const meta = {
    ...rest,
    savedToPhotos: Boolean(record.savedToPhotos),
    favorite: Boolean(record.favorite),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readwrite');
    tx.objectStore(STORE_NAME).put(meta);
    if (blob) {
      tx.objectStore(BLOB_STORE_NAME).put({ id: record.id, blob });
    }
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function listMediaItems() {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      const rawItems = req.result || [];
      const items = rawItems.map((item) => {
        if (item && 'blob' in item) {
          const { blob: _legacyBlob, ...meta } = item;
          return meta;
        }
        return item;
      });
      items.sort((a, b) => b.createdAt - a.createdAt);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function countMediaItems() {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).count();
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => reject(req.error);
  });
}

export async function getLatestMediaSummary() {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    let count = 0;
    let latest = null;

    const countReq = store.count();
    countReq.onsuccess = () => {
      count = countReq.result || 0;
    };

    try {
      const idx = store.index('createdAt');
      const cursorReq = idx.openCursor(null, 'prev');
      cursorReq.onsuccess = () => {
        const val = cursorReq.result?.value || null;
        if (val && 'blob' in val) {
          const { blob: _legacyBlob, ...meta } = val;
          latest = meta;
        } else {
          latest = val;
        }
      };
    } catch {
      // Fall back gracefully if createdAt index is missing
    }

    tx.oncomplete = () => resolve({ count, latest });
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function getMediaBlob(id) {
  if (!id) return null;
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([BLOB_STORE_NAME, STORE_NAME], 'readonly');
    const blobStore = tx.objectStore(BLOB_STORE_NAME);
    const metaStore = tx.objectStore(STORE_NAME);
    let resultBlob = null;

    const blobReq = blobStore.get(id);
    blobReq.onsuccess = () => {
      if (blobReq.result?.blob) {
        resultBlob = blobReq.result.blob;
        return;
      }
      // Backward compatibility for legacy v1 records stored inline in `media`
      const legacyReq = metaStore.get(id);
      legacyReq.onsuccess = () => {
        resultBlob = legacyReq.result?.blob || null;
      };
    };

    tx.oncomplete = () => resolve(resultBlob);
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function getMediaBlobsBatch(ids) {
  const blobMap = new Map();
  if (!ids || !ids.length) return blobMap;
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (!uniqueIds.length) return blobMap;

  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([BLOB_STORE_NAME, STORE_NAME], 'readonly');
    const blobStore = tx.objectStore(BLOB_STORE_NAME);
    const metaStore = tx.objectStore(STORE_NAME);

    for (const id of uniqueIds) {
      const req = blobStore.get(id);
      req.onsuccess = () => {
        if (req.result?.blob) {
          blobMap.set(id, req.result.blob);
        } else {
          const legacyReq = metaStore.get(id);
          legacyReq.onsuccess = () => {
            if (legacyReq.result?.blob) {
              blobMap.set(id, legacyReq.result.blob);
            }
          };
        }
      };
    }

    tx.oncomplete = () => resolve(blobMap);
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function hydrateMediaItems(items) {
  if (!items || !items.length) return [];
  const missingIds = items.filter((item) => item && !item.blob).map((item) => item.id);
  if (missingIds.length === 0) return items;

  const blobMap = await getMediaBlobsBatch(missingIds);
  return items.map((item) => {
    if (!item || item.blob) return item;
    return {
      ...item,
      blob: blobMap.get(item.id) || null,
    };
  });
}

export async function getMediaItem(id) {
  if (!id) return null;
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readonly');
    const metaStore = tx.objectStore(STORE_NAME);
    const blobStore = tx.objectStore(BLOB_STORE_NAME);
    let metaRec = null;
    let blobRec = null;

    const metaReq = metaStore.get(id);
    metaReq.onsuccess = () => {
      metaRec = metaReq.result || null;
    };
    const blobReq = blobStore.get(id);
    blobReq.onsuccess = () => {
      blobRec = blobReq.result || null;
    };

    tx.oncomplete = () => {
      if (!metaRec) {
        resolve(null);
        return;
      }
      resolve({
        ...metaRec,
        blob: blobRec?.blob || metaRec.blob || null,
      });
    };
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function markMediaSaved(ids) {
  if (!ids || !ids.length) return;
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (!uniqueIds.length) return;

  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);

    for (const id of uniqueIds) {
      const req = store.get(id);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && !rec.savedToPhotos) {
          rec.savedToPhotos = true;
          store.put(rec);
        }
      };
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function setMediaFavorite(id, favorite) {
  if (!id) return;
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(id);
    req.onsuccess = () => {
      const rec = req.result;
      if (rec) {
        rec.favorite = Boolean(favorite);
        store.put(rec);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function deleteMediaItems(ids) {
  if (!ids || !ids.length) return;
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readwrite');
    const metaStore = tx.objectStore(STORE_NAME);
    const blobStore = tx.objectStore(BLOB_STORE_NAME);
    for (const id of ids) {
      metaStore.delete(id);
      blobStore.delete(id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function clearAllMedia() {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readwrite');
    tx.objectStore(STORE_NAME).clear();
    tx.objectStore(BLOB_STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(txFailure(tx));
    tx.onabort = () => reject(txFailure(tx));
  });
}

export async function getStorageSummary() {
  const items = await listMediaItems();
  const totalBytes = items.reduce((acc, item) => acc + (item.size || 0), 0);
  return { count: items.length, totalBytes };
}

export function canShareFiles(files) {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files })
  );
}

export async function shareMediaItems(items) {
  if (!items || !items.length) return { ok: false, empty: true };
  const hydrated = await hydrateMediaItems(items);
  const validItems = hydrated.filter((item) => item && item.blob);
  if (!validItems.length) return { ok: false, empty: true };

  const files = validItems.map(
    (item) => new File([item.blob], item.filename, { type: item.mimeType || item.blob.type })
  );

  if (!canShareFiles(files)) {
    return { ok: false, unsupported: true, hydrated: validItems };
  }

  try {
    await navigator.share({
      files,
      title: files.length === 1 ? files[0].name : `QuietCam (${files.length}件)`,
    });
    return { ok: true, hydrated: validItems };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, aborted: true };
    }
    return { ok: false, error: err, hydrated: validItems };
  }
}

export function downloadMediaItem(item) {
  if (!item || !item.blob) return;
  const url = URL.createObjectURL(item.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = item.filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatTimestamp(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
