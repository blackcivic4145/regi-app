// レシートの文字読み取り（OCR）（2026-12-13 v1.7.0 追加）
// 理由: レシートを撮るだけで、日付・金額・店名・商品名を経費の入力欄に入れられるようにするため。
//       tesseract.js（vendor/tesseract）を使い、端末の中だけで読み取る（写真を外部に送らない）。
//
// 読み取りの手順（実際のレシート3枚で比べて決めた）
//   1. 写真の中から、レシートの白い紙の部分を切り出す（背景の机や手が文字に読まれないように）
//   2. 白黒（グレー）にして明暗をはっきりさせ、長い辺 2400px で1回目の読み取り
//   3. 結果が足りないとき（日付・金額・店名のどれかがあやしい）は、影や明るさのむらに強い2値化をして
//      長い辺 3200px で2回目を読み取り、2回の結果を項目ごとに多数決でまとめる
//   ※ 読み取りの細かい方式は「1つの文章のかたまり」（PSM 6）が、レシートでは一番よかった

import { log, logError } from './util.js';

const BASE = new URL('./vendor/tesseract/', document.baseURI).href;
const IDLE_MS = 3 * 60 * 1000; // 使い終わって3分たったら、読み取りの部品をメモリから外す

let worker = null;
let loading = null;
let idleTimer = null;
let progressCb = null;
let abortCurrent = null; // 読み取り中の処理を「やめる」で終わらせるための関数（2026-12-13）

function loadScript() {
  if (window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `${BASE}tesseract.min.js`;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('読み取りの部品を読み込めませんでした。初めて使うときはネットにつないでください。'));
    document.head.appendChild(s);
  });
}

async function getWorker() {
  if (worker) return worker;
  if (!loading) {
    loading = (async () => {
      await loadScript();
      const T = window.Tesseract;
      const w = await T.createWorker('jpn', T.OEM.LSTM_ONLY, {
        workerPath: `${BASE}worker.min.js`,
        corePath: `${BASE}core`,
        langPath: `${BASE}lang`,
        gzip: true,
        workerBlobURL: false,
        logger: (m) => progressCb?.(m),
        errorHandler: (e) => logError('文字読み取りの部品でエラー', e),
      });
      await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
      log('文字読み取りの部品を準備しました');
      return w;
    })();
  }
  try {
    worker = await loading;
  } finally {
    loading = null;
  }
  return worker;
}

/** 読み取りの部品を止める（「やめる」を押したときや、しばらく使わなかったとき） */
export async function stopOcr() {
  clearTimeout(idleTimer);
  // 部品を止めると読み取り中の処理は終わらないままになるので、先に「やめた」として終わらせる
  abortCurrent?.(new Error('読み取りをやめました'));
  abortCurrent = null;
  const w = worker;
  worker = null;
  if (w) {
    try {
      await w.terminate();
    } catch {
      /* すでに止まっていればよい */
    }
  }
}

function scheduleIdleStop() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stopOcr(), IDLE_MS);
}

// ───────── 画像の下ごしらえ ─────────

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('画像を読み込めませんでした'));
    };
    img.src = url;
  });
}

/** 画像を指定の大きさでキャンバスに描き、グレーの明るさ（0〜255）の配列を返す */
function grayOf(img, sx, sy, sw, sh, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
  const data = g.getImageData(0, 0, w, h);
  const px = data.data;
  const gray = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000;
  return { canvas, ctx: g, data, gray, w, h };
}

/** 大津の方法で、明るい部分と暗い部分を分けるしきい値を求める */
function otsu(gray) {
  const hist = new Float64Array(256);
  for (const v of gray) hist[v]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let th = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      th = t;
    }
  }
  return th;
}

/** 条件を満たす位置が一番長く続く範囲 [start, end] */
function longestRun(n, test) {
  let best = [0, n - 1];
  let bestLen = -1;
  let start = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && test(i)) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start > bestLen) {
        bestLen = i - start;
        best = [start, i - 1];
      }
      start = -1;
    }
  }
  return bestLen > 0 ? best : [0, n - 1];
}

/** 写真の中のレシート（白い紙）の範囲を、元の画像の座標で返す */
function findReceipt(img) {
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const scale = Math.min(1, 900 / Math.max(W, H));
  const w = Math.round(W * scale);
  const h = Math.round(H * scale);
  const { gray } = grayOf(img, 0, 0, W, H, w, h);
  const t = otsu(gray);
  const colBright = new Float32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (gray[y * w + x] > t) colBright[x]++;
  const [c0, c1] = longestRun(w, (x) => colBright[x] / h > 0.3);
  const rowBright = new Float32Array(h);
  for (let y = 0; y < h; y++) for (let x = c0; x <= c1; x++) if (gray[y * w + x] > t) rowBright[y]++;
  const [r0, r1] = longestRun(h, (y) => rowBright[y] / (c1 - c0 + 1) > 0.3);
  const pad = 6;
  const x0 = Math.max(0, (c0 - pad) / scale);
  const y0 = Math.max(0, (r0 - pad) / scale);
  const x1 = Math.min(W, (c1 + 1 + pad) / scale);
  const y1 = Math.min(H, (r1 + 1 + pad) / scale);
  // 切り出しが小さすぎるとき（白い紙が見つからない）は、写真全体を使う
  if ((x1 - x0) * (y1 - y0) < W * H * 0.08) return { x: 0, y: 0, w: W, h: H };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 明暗をはっきりさせる（明るい方・暗い方それぞれ1%を切り捨てて広げる） */
function autoContrast(gray) {
  const hist = new Uint32Array(256);
  for (const v of gray) hist[v]++;
  const cut = gray.length * 0.01;
  let lo = 0;
  let hi = 255;
  for (let acc = 0; lo < 255 && (acc += hist[lo]) <= cut; lo++);
  for (let acc = 0; hi > 0 && (acc += hist[hi]) <= cut; hi--);
  if (hi <= lo) return;
  const k = 255 / (hi - lo);
  for (let i = 0; i < gray.length; i++) gray[i] = (gray[i] - lo) * k;
}

/** Bradley の方法で2値化する（周りの平均より15%以上暗い所を黒にする。影や明るさのむらに強い） */
function binarize(gray, w, h, win, k = 0.15) {
  const ii = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      ii[(y + 1) * (w + 1) + x + 1] = ii[y * (w + 1) + x + 1] + row;
    }
  }
  const r = win >> 1;
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r);
    const yb = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const xa = Math.max(0, x - r);
      const xb = Math.min(w, x + r + 1);
      const s = ii[yb * (w + 1) + xb] - ii[ya * (w + 1) + xb] - ii[yb * (w + 1) + xa] + ii[ya * (w + 1) + xa];
      const cnt = (yb - ya) * (xb - xa);
      out[y * w + x] = gray[y * w + x] * cnt < s * (1 - k) ? 0 : 255;
    }
  }
  return out;
}

/** 読み取り用の画像を作る（mode: 'gray' か 'bin'） */
function prepare(img, box, longSide, mode) {
  const scale = longSide / Math.max(box.w, box.h);
  const w = Math.max(1, Math.round(box.w * scale));
  const h = Math.max(1, Math.round(box.h * scale));
  const p = grayOf(img, box.x, box.y, box.w, box.h, w, h);
  autoContrast(p.gray);
  const out = mode === 'bin' ? binarize(p.gray, w, h, Math.max(15, Math.round(longSide / 60)) | 1) : p.gray;
  const px = p.data.data;
  for (let i = 0, j = 0; j < out.length; i += 4, j++) {
    px[i] = px[i + 1] = px[i + 2] = out[j];
    px[i + 3] = 255;
  }
  p.ctx.putImageData(p.data, 0, 0);
  return p.canvas;
}

async function recognizeLines(canvas) {
  const aborted = new Promise((_, reject) => (abortCurrent = reject));
  const w = await Promise.race([getWorker(), aborted]);
  const { data } = await Promise.race([w.recognize(canvas, {}, { text: true, blocks: true }), aborted]);
  abortCurrent = null;
  const lines = [];
  for (const b of data.blocks || []) {
    for (const p of b.paragraphs || []) {
      for (const l of p.lines || []) {
        lines.push({
          text: String(l.text || '').replace(/\n$/, ''),
          conf: Math.round(l.confidence),
          words: (l.words || []).map((x) => ({ text: x.text, conf: Math.round(x.confidence), bbox: x.bbox })),
        });
      }
    }
  }
  const width = canvas.width;
  canvas.width = 0; // iPhone のキャンバスのメモリを早めに返す
  canvas.height = 0;
  return { lines, width };
}

/**
 * レシートの写真を読み取る
 * @param blob 写真（撮ったまま・選んだままのファイル）
 * @param opts.onProgress (段階の文字, 0〜1) を受け取る
 * @param opts.needMore (1回目の行) => boolean  2回目を読み取るかどうか（結果が足りないときだけ）
 * @returns [{ lines, width }（1回目）, { lines, width }（2回目、読んだときだけ）]  width は読み取った画像の幅
 */
export async function readReceipt(blob, { onProgress, needMore } = {}) {
  const started = Date.now();
  const img = await loadImage(blob);
  const box = findReceipt(img);
  const passes = [
    { mode: 'gray', side: 2400, label: '1回目' },
    { mode: 'bin', side: 3200, label: '2回目' },
  ];
  const results = [];
  try {
    for (let i = 0; i < passes.length; i++) {
      const pass = passes[i];
      if (i > 0 && needMore && !needMore(results[0])) break;
      progressCb = (m) => {
        if (m.status === 'recognizing text') onProgress?.(`文字を読み取っています（${pass.label}）`, m.progress);
        else if (/loading|initializ/.test(m.status)) onProgress?.('読み取りの準備をしています（初めてのときは約20MBを読み込みます）', m.progress);
      };
      onProgress?.(i === 0 ? '読み取りの準備をしています' : `文字を読み取っています（${pass.label}）`, 0);
      const canvas = prepare(img, box, pass.side, pass.mode);
      results.push(await recognizeLines(canvas));
    }
  } finally {
    progressCb = null;
    scheduleIdleStop();
  }
  log(`レシート読み取り ${results.length}回 ${Date.now() - started}ms 行数=${results.map((r) => r.lines.length).join('/')}`);
  return results;
}
