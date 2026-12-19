// Service Worker（オフライン対応）
// 理由: 会計中はネットにつながらないため、アプリの画面とプログラムを iPad 内に保存しておき、
//       電波がなくても必ず起動できるようにする。
//       更新するときは VERSION を上げる → 次にネットにつながったときに新しい版が入る
// 変更日: 2026-12-13（1.1.0: 取扱説明書と画像をオフライン用に追加、ページ遷移の扱いを修正／1.1.1: iPad のステータスバーと重なる問題を修正／1.2.0: カテゴリーとグラフを追加／1.2.1: カテゴリー欄を品名の上へ移動／1.2.2: カテゴリー欄を常に表示／1.3.0: iPhone 向けレイアウト／1.3.1: iCloud同期の接続テストを追加／1.3.2: iCloudの設定を記入／1.3.3: iCloudのデータ型を RegiItem 1つに統一／1.4.0: iCloud 自動同期を追加／1.5.0: 売上入力モードを追加／1.6.0: 経費を追加／1.7.0: レシートの読み取りを追加／1.8.0: イベントを追加／1.9.0: 月の売上を追加／1.10.0: 月のカレンダーを追加／1.10.1: 月の欄を大きく／1.11.0: ネットを追加／1.11.1: 店舗の表示／1.11.2: 店舗・イベント・ネットの表示から「・」をなくす／1.11.3: 復元でイベント・ネットの一覧が戻らない不具合を修正／1.12.0: 100件のテストデータ）

const VERSION = '1.12.0';
const CACHE = `regi-${VERSION}`;
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/categories.js',
  './js/chart.js',
  './js/cloud-config.js',
  './js/cloudkit.js',
  './js/cloud-test.js',
  './cloud-test.html',
  './cloud-callback.html',
  './js/db.js',
  './js/export.js',
  './js/settings.js',
  './js/sync.js',
  './js/expenses.js',
  './js/expense-model.js',
  './js/ocr.js',
  './js/receipt-parse.js',
  './js/events.js',
  './js/testdata.js',
  './js/util.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  // 取扱説明書（オフラインでも見られるように保存する）
  './manual.html',
  './css/manual.css',
  './manual/img/register.jpg',
  './manual/img/checkout_short.jpg',
  './manual/img/checkout_ok.jpg',
  './manual/img/done.jpg',
  './manual/img/history.jpg',
  './manual/img/export_csv.jpg',
  './manual/img/export_more.jpg',
  './manual/img/settings.jpg',
  './manual/img/settings_categories.jpg',
  './manual/img/settings_presets.jpg',
  './manual/img/graph.jpg',
  './manual/img/update.jpg',
  './manual/img/topbar.jpg',
  './manual/img/sync_on.jpg',
  './manual/img/sync_off.jpg',
  './manual/img/mode_panel.jpg',
  './manual/img/entry.jpg',
  './manual/img/expense.jpg',
  './manual/img/exp_export.jpg',
  './manual/img/exp_settings.jpg',
  './manual/img/exp_scan.jpg',
  './manual/img/event_picker.jpg',
  './manual/img/event_chip.jpg',
  './manual/img/history_event.jpg',
  './manual/img/history_calendar.jpg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // cache: 'reload' で HTTP キャッシュを通さず、必ず最新のファイルを保存する
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

// 文字読み取りの部品（約20MB）は、使ったときだけ保存する別の入れ物に入れる（2026-12-13 v1.7.0）
// 理由: レジだけ使う端末に、毎回の更新で大きなファイルを読み込ませないため。版を上げても消さない
const OCR_CACHE = 'ocr-tesseract-7.0.0';

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('regi-') && k !== CACHE) || (k.startsWith('ocr-') && k !== OCR_CACHE)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 保存してあるファイルを優先して返す（オフラインでも即起動するため）
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // 説明書（manual.html）などは本物のページを返し、見つからないときだけレジ画面を返す
    event.respondWith(
      caches
        .match(req, { ignoreSearch: true })
        .then((cached) => cached || fetch(req))
        .catch(() => caches.match('./index.html')),
    );
    return;
  }
  if (url.pathname.includes('/vendor/tesseract/')) {
    // 一度読み込んだら保存し、次からはオフラインでも使えるようにする
    event.respondWith(
      caches.open(OCR_CACHE).then((cache) =>
        cache.match(req).then(
          (cached) =>
            cached ||
            fetch(req).then((res) => {
              if (res.ok) cache.put(req, res.clone());
              return res;
            }),
        ),
      ),
    );
    return;
  }
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((cached) => cached || fetch(req)));
});
