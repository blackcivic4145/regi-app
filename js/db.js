// iPad 内のデータベース（IndexedDB）への保存・読み出し
// 理由: 会計中はオフラインのため、売上データはすべて端末内に保存する。
//       localStorage より大きなデータを安全に扱え、トランザクションで書き込みの途中失敗も防げる IndexedDB を使う
// 変更日: 2026-12-13

const DB_NAME = 'regi-app';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // sales: 会計1回分（レシート1枚）ごとのデータ
      if (!db.objectStoreNames.contains('sales')) {
        const store = db.createObjectStore('sales', { keyPath: 'id' });
        store.createIndex('dayKey', 'dayKey');
      }
      // exports: freee 用 CSV に書き出した日の記録（二重取り込み防止用）
      if (!db.objectStoreNames.contains('exports')) {
        db.createObjectStore('exports', { keyPath: 'dayKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/**
 * トランザクションを1つ実行する共通処理
 * fn がリクエストを返した場合はその結果を、返さない場合は undefined を resolve する
 * （完了は oncomplete で判定するので、書き込みが確定してから次へ進める）
 */
async function run(storeName, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    const req = fn(store);
    if (req && 'onsuccess' in req) {
      req.onsuccess = () => {
        result = req.result;
      };
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const db = {
  addSale: (sale) => run('sales', 'readwrite', (s) => s.add(sale)),
  deleteSale: (id) => run('sales', 'readwrite', (s) => s.delete(id)),
  getAllSales: () => run('sales', 'readonly', (s) => s.getAll()),

  getAllExports: () => run('exports', 'readonly', (s) => s.getAll()),
  putExports: (records) =>
    run('exports', 'readwrite', (s) => {
      for (const r of records) s.put(r);
    }),
  deleteExport: (dayKey) => run('exports', 'readwrite', (s) => s.delete(dayKey)),

  /** バックアップからの復元。同じIDの会計は上書き、それ以外は追加（既存データは消さない） */
  async restore({ sales = [], exports = [] }) {
    await run('sales', 'readwrite', (s) => {
      for (const sale of sales) s.put(sale);
    });
    await run('exports', 'readwrite', (s) => {
      for (const r of exports) s.put(r);
    });
  },
};
