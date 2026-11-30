function request(value) {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

export async function openJournal() {
  const open = indexedDB.open("cryptoapp-kronos", 1);
  open.onupgradeneeded = () => {
    const db = open.result;
    const journal = db.createObjectStore("journal", { keyPath: "prediction.id" });
    journal.createIndex("profile", ["prediction.key", "prediction.anchor"]);
  };
  const db = await request(open);
  db.onversionchange = () => db.close();

  function write(row, insert) {
    const tx = db.transaction("journal", "readwrite");
    const store = tx.objectStore("journal");
    if (insert) store.add(row);
    else store.put(row);
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new Error("Kronos journal write failed."));
    });
  }

  function recent(key, limit = 36) {
    const tx = db.transaction("journal");
    const range = IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
    const cursor = tx.objectStore("journal").index("profile").openCursor(range, "prev");
    return new Promise((resolve, reject) => {
      const rows = [];
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        if (!cursor.result || rows.length >= limit) { resolve(rows); return; }
        rows.push(cursor.result.value);
        cursor.result.continue();
      };
    });
  }

  return { recent, write, get: (id) => request(db.transaction("journal").objectStore("journal").get(id)) };
}
