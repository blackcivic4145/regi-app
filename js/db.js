// iPad 内のデータベース（IndexedDB）への保存・読み出し
// 理由: 会計中はオフラインのため、売上データはすべて端末内に保存する。
//       localStorage より大きなデータを安全に扱え、トランザクションで書き込みの途中失敗も防げる IndexedDB を使う
// 変更日: 2026-12-13
//   2026-12-13 v1.4.0: iCloud 同期のため、送信待ち（outbox）と取り消した会計の記録（tombstones）を追加（DB_VERSION 2）
//   2026-12-13 v1.6.0: 経費（expenses）とレシート写真（receipts）を追加（DB_VERSION 3）

const DB_NAME = 'regi-app';
const DB_VERSION = 3;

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
      // outbox: iCloud へまだ送っていない変更（2026-12-13 v1.4.0 追加）
      //   理由: 会計中はオフラインなので、変更をいったんここに貯め、つながったときにまとめて送る
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'recordName' });
      }
      // tombstones: 取り消した会計のID（2026-12-13 v1.4.0 追加）
      //   理由: ほかの端末から同じ会計が届いても、取り消した会計を生き返らせないため
      if (!db.objectStoreNames.contains('tombstones')) {
        db.createObjectStore('tombstones', { keyPath: 'id' });
      }
      // expenses: 経費1件ごとのデータ（2026-12-13 v1.6.0 追加）
      if (!db.objectStoreNames.contains('expenses')) {
        const store = db.createObjectStore('expenses', { keyPath: 'id' });
        store.createIndex('dayKey', 'dayKey');
      }
      // receipts: レシート写真（画像と縮小画像）。撮った端末だけに保存し、iCloud には送らない（2026-12-13 v1.6.0 追加）
      if (!db.objectStoreNames.contains('receipts')) {
        const store = db.createObjectStore('receipts', { keyPath: 'id' });
        store.createIndex('expenseId', 'expenseId');
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // 新しい版のアプリが同じデータベースを開こうとしたら、こちらを閉じて邪魔をしない
      db.onversionchange = () => db.close();
      resolve(db);
    };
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

/** 経費と、その経費のレシート写真をまとめて消す（同じトランザクションの中で） */
function deleteExpenseIn(expenses, receipts, id) {
  expenses.delete(id);
  const req = receipts.index('expenseId').openKeyCursor(IDBKeyRange.only(id));
  req.onsuccess = () => {
    const cur = req.result;
    if (!cur) return;
    receipts.delete(cur.primaryKey);
    cur.continue();
  };
}

/**
 * 複数の保存先にまたがる書き込みを1つのトランザクションで行う（2026-12-13 v1.4.0 追加）
 * 理由: 同期で届いたデータの反映（売上の追加・削除と送信待ちの整理など）を、途中で止まっても半端にならないようにするため
 * @param fn (stores) => void  stores は { sales, exports, outbox, tombstones } のうち指定したもの
 */
async function runMany(storeNames, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    const stores = Object.fromEntries(storeNames.map((n) => [n, tx.objectStore(n)]));
    fn(stores);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const db = {
  addSale: (sale) => run('sales', 'readwrite', (s) => s.add(sale)),
  // 会計のイベントを付け直したとき（2026-12-15 v1.8.0）
  putSale: (sale) => run('sales', 'readwrite', (s) => s.put(sale)),
  deleteSale: (id) => run('sales', 'readwrite', (s) => s.delete(id)),
  getAllSales: () => run('sales', 'readonly', (s) => s.getAll()),
  getAllSaleIds: () => run('sales', 'readonly', (s) => s.getAllKeys()),

  getAllExports: () => run('exports', 'readonly', (s) => s.getAll()),
  putExports: (records) =>
    run('exports', 'readwrite', (s) => {
      for (const r of records) s.put(r);
    }),
  deleteExport: (dayKey) => run('exports', 'readwrite', (s) => s.delete(dayKey)),

  /** バックアップからの復元。同じIDの会計は上書き、それ以外は追加（既存データは消さない） */
  async restore({ sales = [], exports = [], expenses = [] }) {
    await run('sales', 'readwrite', (s) => {
      for (const sale of sales) s.put(sale);
    });
    await run('exports', 'readwrite', (s) => {
      for (const r of exports) s.put(r);
    });
    // 経費（2026-12-13 v1.6.0）。写真はバックアップに入らないので、この端末にある写真はそのまま残す
    await run('expenses', 'readwrite', (s) => {
      for (const e of expenses) s.put(e);
    });
  },

  // ───────── 経費とレシート写真（2026-12-13 v1.6.0 追加） ─────────

  getAllExpenses: () => run('expenses', 'readonly', (s) => s.getAll()),
  putExpenses: (list) =>
    run('expenses', 'readwrite', (s) => {
      for (const e of list) s.put(e);
    }),
  /** 経費を保存し、新しく撮ったレシート写真も同じトランザクションで保存する（片方だけ残らないように） */
  saveExpense: (expense, newReceipts = [], removedReceiptIds = []) =>
    runMany(['expenses', 'receipts'], ({ expenses, receipts }) => {
      expenses.put(expense);
      for (const r of newReceipts) receipts.put(r);
      for (const id of removedReceiptIds) receipts.delete(id);
    }),
  deleteExpense: (id) => runMany(['expenses', 'receipts'], ({ expenses, receipts }) => deleteExpenseIn(expenses, receipts, id)),
  getReceipt: (id) => run('receipts', 'readonly', (s) => s.get(id)),
  getReceiptsOf: (expenseId) => run('receipts', 'readonly', (s) => s.index('expenseId').getAll(expenseId)),

  // ───────── iCloud 同期用（2026-12-13 v1.4.0 追加） ─────────

  /** 送信待ちを追加・上書きする（同じレコードへの変更は最新の1件だけ残る） */
  putOutbox: (items) =>
    run('outbox', 'readwrite', (s) => {
      for (const it of items) s.put(it);
    }),
  getOutbox: () => run('outbox', 'readonly', (s) => s.getAll()),
  countOutbox: () => run('outbox', 'readonly', (s) => s.count()),
  clearOutbox: () => run('outbox', 'readwrite', (s) => s.clear()),
  deleteOutbox: (names) =>
    run('outbox', 'readwrite', (s) => {
      for (const n of names) s.delete(n);
    }),
  /**
   * 送り終えた送信待ちを消す。ただし送信中に同じレコードがまた変更されていたら（中身が違えば）残す
   * 理由: 送信中に設定を変えた場合などに、新しい変更を送り忘れないため
   */
  deleteOutboxIfSame: (items) =>
    runMany(['outbox'], ({ outbox }) => {
      for (const it of items) {
        const req = outbox.get(it.recordName);
        req.onsuccess = () => {
          const cur = req.result;
          if (cur && cur.updatedAt === it.updatedAt && cur.payload === it.payload && cur.deleted === it.deleted) outbox.delete(it.recordName);
        };
      }
    }),

  putTombstones: (list) =>
    run('tombstones', 'readwrite', (s) => {
      for (const t of list) s.put(t);
    }),
  getAllTombstones: () => run('tombstones', 'readonly', (s) => s.getAll()),
  deleteTombstones: (ids) =>
    run('tombstones', 'readwrite', (s) => {
      for (const id of ids) s.delete(id);
    }),

  /**
   * 同期で届いた変更をまとめて反映する
   * @param {{ salesPut?, salesDelete?, expensesPut?, expensesDelete?, exportsPut?, exportsDelete?, tombstonesPut?, outboxPut?, outboxDelete? }} w
   */
  applyBatch: (w) =>
    runMany(['sales', 'exports', 'outbox', 'tombstones', 'expenses', 'receipts'], ({ sales, exports, outbox, tombstones, expenses, receipts }) => {
      for (const x of w.salesPut || []) sales.put(x);
      for (const id of w.salesDelete || []) sales.delete(id);
      for (const x of w.expensesPut || []) expenses.put(x);
      for (const id of w.expensesDelete || []) deleteExpenseIn(expenses, receipts, id);
      for (const x of w.exportsPut || []) exports.put(x);
      for (const k of w.exportsDelete || []) exports.delete(k);
      for (const x of w.tombstonesPut || []) tombstones.put(x);
      for (const n of w.outboxDelete || []) outbox.delete(n);
      for (const x of w.outboxPut || []) outbox.put(x);
    }),
};
