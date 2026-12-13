// 経費の入力・一覧・freee 用 CSV（2026-12-13 v1.6.0 追加）
// 理由: 仕入れ（部材費など）・交通費・工具や備品などの経費も、売上と同じように freee 会計へ取り込み、
//       確定申告の書類に使えるようにするため。入れ方はレジと同じテンキーで、レシート写真も残せるようにする
//
// 決まりごと
//   - 経費は1件ずつ「支出・決済済み」の取引として freee に書き出す（勘定科目・税区分・決済口座は設定で変えられる）
//   - 経費の内容は iCloud 同期で iPhone と iPad にそろえる。レシート写真は撮った端末だけに保存する
//   - 書き出した経費を直したときは「書き出し後に修正」の印を付け、freee 側も直してもらう

import { db } from './db.js';
import { dayKey, displayDay, yen, log, logError, escapeHtml, newId, jstTimestamp, toCsv } from './util.js';
import { EXPENSE_KINDS, PAY_METHODS, ASSET_NOTICE_AMOUNT, kindOf, methodOf } from './expense-model.js';
import { expenseMissingSettings, buildExpenseFreeeRows, expenseFileName, buildExpenseListCsv } from './export.js';
import { deviceId } from './cloudkit.js';
import * as sync from './sync.js';
// レシートの読み取り（2026-12-13 v1.7.0 追加）
import { readReceipt, stopOcr } from './ocr.js';
import { parseReceipt, mergeParsed, lastAmount, findDate } from './receipt-parse.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

/** レシート写真の大きさ（長い辺）と画質。文字が読める程度に縮めて、端末の容量を使いすぎないようにする */
const IMAGE_MAX = 1600;
const IMAGE_QUALITY = 0.82;
const THUMB_MAX = 320;
const THUMB_QUALITY = 0.7;
const MAX_PHOTOS = 10;

/** app.js から受け取る共通の部品（toast・テンキー・ファイル保存・設定の読み出しなど） */
let ctx = null;

const st = {
  list: [], // 経費の一覧（端末内）
  form: null, // 入力中の内容
  month: '', // 一覧で表示している月（YYYY-MM）
  pendingCsv: null, // 作成済みで、まだ保存していない freee 用 CSV
  saving: false,
  ocr: { runId: 0, running: false, result: null, selected: -1 }, // レシートの読み取り（2026-12-13 v1.7.0）
};

const formUrls = new Set(); // 入力欄の写真の表示用URL（描き直すたびに解放する）
const listUrls = new Set(); // 一覧の写真の表示用URL
let viewing = null; // 大きく表示している写真 { blob, name }

function newForm(keep = {}) {
  return {
    day: keep.day || '',
    kind: keep.kind || 'purchase',
    rate: keep.rate || 10,
    method: keep.method || 'cash',
    amountText: '',
    memo: '',
    payee: '',
    invoiceNo: '', // レシートから読み取った登録番号（インボイス）（2026-12-13 v1.7.0）
    photos: [],
    removed: [],
    editingId: null,
    filled: new Set(), // レシートから自動で入れた欄（確認してもらうために色を付ける）
  };
}

const todayKey = () => dayKey(new Date());

/** 入力中の経費の日付（選んだ日が今日より前ならその日、それ以外は今日） */
function formDay() {
  const t = todayKey();
  return st.form.day && st.form.day < t ? st.form.day : t;
}

export function getExpenses() {
  return st.list;
}

export async function loadExpenses() {
  st.list = await db.getAllExpenses();
}

// ───────── 初期化 ─────────

/**
 * @param c { toast, buildKeypad, applyKey, saveFile, settings: () => object, isActive: (tab) => boolean }
 */
export function initExpenses(c) {
  ctx = c;
  st.form = newForm();
  st.month = todayKey().slice(0, 7);

  $('#exp-kind').innerHTML = EXPENSE_KINDS.map(
    (k) => `<button type="button" data-kind="${k.id}">${escapeHtml(k.label)}${k.sub ? `<small>${escapeHtml(k.sub)}</small>` : ''}</button>`,
  ).join('');
  $('#exp-method').innerHTML = PAY_METHODS.map((m) => `<button type="button" data-method="${m.id}">${escapeHtml(m.label)}</button>`).join('');

  ctx.buildKeypad($('#keypad-exp'), {
    actionId: 'btn-exp-save',
    actionLabel: '登録',
    onKey: (key) => {
      // 内容・支払先を入力中にテンキーを押したらキーボードを閉じる（テンキーが隠れないように）
      if (document.activeElement?.matches('#exp-memo, #exp-payee')) document.activeElement.blur();
      st.form.amountText = ctx.applyKey(st.form.amountText, key);
      unmark('amount');
      renderAmount();
    },
    onAction: saveExpense,
  });

  $('#exp-kind').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kind]');
    if (!b) return;
    st.form.kind = b.dataset.kind;
    unmark('kind');
    renderForm();
  });
  $('#exp-tax').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rate]');
    if (!b) return;
    st.form.rate = Number(b.dataset.rate);
    unmark('rate');
    renderForm();
  });
  $('#exp-method').addEventListener('click', (e) => {
    const b = e.target.closest('[data-method]');
    if (!b) return;
    st.form.method = b.dataset.method;
    unmark('method');
    renderForm();
  });
  $('#exp-date').addEventListener('change', (e) => {
    const v = e.target.value;
    const t = todayKey();
    st.form.day = /^\d{4}-\d{2}-\d{2}$/.test(v) && v < t ? v : '';
    if (v > t) ctx.toast('今日より後の日付は選べません');
    unmark('date');
    renderForm();
  });
  $('#btn-exp-today').addEventListener('click', () => {
    st.form.day = '';
    renderForm();
  });
  $('#exp-memo').addEventListener('input', (e) => {
    st.form.memo = e.target.value;
    unmark('memo', true);
  });
  $('#exp-payee').addEventListener('input', (e) => {
    st.form.payee = e.target.value;
    unmark('payee', true);
  });
  for (const id of ['#exp-memo', '#exp-payee']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') e.target.blur();
    });
  }
  $('#exp-camera').addEventListener('change', onPickPhotos);
  $('#exp-pick').addEventListener('change', onPickPhotos);
  $('#exp-scan').addEventListener('change', onScan);
  $('#btn-exp-ocr-cancel').addEventListener('click', cancelScan);
  $('#btn-exp-ocr-close').addEventListener('click', () => {
    $('#exp-ocr').hidden = true;
  });
  $('#exp-ocr-lines').addEventListener('click', onOcrLineClick);
  $('#exp-photos').addEventListener('click', onFormPhotoClick);
  $('#btn-exp-cancel-edit').addEventListener('click', () => {
    resetForm();
    ctx.toast('修正をやめました');
  });

  $('#btn-exp-prev').addEventListener('click', () => moveMonth(-1));
  $('#btn-exp-next').addEventListener('click', () => moveMonth(1));
  $('#exp-list').addEventListener('click', onListClick);
  $('#btn-exp-photos').addEventListener('click', shareMonthPhotos);

  $('#btn-photo-close').addEventListener('click', closePhoto);
  $('#btn-photo-share').addEventListener('click', shareViewingPhoto);
  $('#modal-photo').addEventListener('click', (e) => {
    if (e.target.id === 'modal-photo') closePhoto();
  });

  $('#btn-exp-build-csv').addEventListener('click', () => {
    const ids = $$('#exp-pending input:checked').map((i) => i.value);
    prepareExpenseCsv(ids);
  });
  $('#btn-exp-share-csv').addEventListener('click', shareExpenseCsv);
  $('#exp-exported').addEventListener('click', onExportedClick);
  $('#btn-exp-list-csv').addEventListener('click', saveExpenseListCsv);
}

// ───────── 入力欄 ─────────

function renderAmount() {
  const amount = Number(st.form.amountText || 0);
  $('#exp-amount').textContent = yen(amount);
  $('#btn-exp-save').disabled = !(amount > 0) || st.saving;
  renderNotice();
}

/** 10万円以上の工具・備品のお知らせ */
function renderNotice() {
  const amount = Number(st.form.amountText || 0);
  const box = $('#exp-notice');
  const show = st.form.kind === 'tool' && amount >= ASSET_NOTICE_AMOUNT;
  box.hidden = !show;
  box.textContent = show ? '10万円以上の工具・備品は、消耗品費ではなく固定資産（減価償却）として扱う場合があります。freeeでの扱いは税理士・税務署に確認してください。' : '';
}

function renderForm() {
  const f = st.form;
  const t = todayKey();
  const day = formDay();
  const input = $('#exp-date');
  input.max = t;
  if (input.value !== day) input.value = day;
  $('#exp-date-row').classList.toggle('past', day !== t);
  $('#btn-exp-today').hidden = day === t;
  for (const b of $$('#exp-kind [data-kind]')) b.classList.toggle('on', b.dataset.kind === f.kind);
  for (const b of $$('#exp-tax [data-rate]')) b.classList.toggle('on', Number(b.dataset.rate) === f.rate);
  for (const b of $$('#exp-method [data-method]')) b.classList.toggle('on', b.dataset.method === f.method);
  if ($('#exp-memo').value !== f.memo) $('#exp-memo').value = f.memo;
  if ($('#exp-payee').value !== f.payee) $('#exp-payee').value = f.payee;
  $('#exp-form-title').textContent = f.editingId ? '経費を直す' : '経費を入れる';
  $('#btn-exp-cancel-edit').hidden = !f.editingId;
  $('#exp-form').classList.toggle('editing', !!f.editingId);
  $('#btn-exp-save').textContent = f.editingId ? '保存' : '登録';
  renderAmount();
  renderFormPhotos();
  renderMarks();
}

// ───────── レシートの読み取り（2026-12-13 v1.7.0 追加） ─────────

/** 欄と、印を付ける画面の部品の対応 */
const MARK_TARGETS = {
  date: '#exp-date-row',
  kind: '#exp-kind',
  memo: '#exp-memo',
  payee: '#exp-payee',
  amount: '#exp-amount',
  rate: '#exp-tax',
  method: '#exp-method',
};

function renderMarks() {
  for (const [key, sel] of Object.entries(MARK_TARGETS)) $(sel).classList.toggle('ocr-filled', st.form.filled.has(key));
}

/** 自動で入れた欄を手で変えたら、その欄の印を外す（文字の入力中は描き直さず、印だけ外す） */
function unmark(key, quiet = false) {
  if (!st.form.filled.has(key)) return;
  st.form.filled.delete(key);
  if (quiet) $(MARK_TARGETS[key]).classList.remove('ocr-filled');
}

function showOcrStatus(text, progress) {
  $('#exp-ocr').hidden = false;
  $('#exp-ocr-status').hidden = false;
  $('#exp-ocr-result').hidden = true;
  $('#exp-ocr-text').textContent = text;
  $('#exp-ocr-bar').style.width = `${Math.round(Math.max(0, Math.min(1, progress || 0)) * 100)}%`;
  $('#btn-exp-scan').classList.add('disabled');
}

function endOcrStatus() {
  $('#exp-ocr-status').hidden = true;
  $('#btn-exp-scan').classList.remove('disabled');
}

/** 1回目の読み取りで足りなければ、2回目も読む（日付・金額・店名・税率がそろっていれば1回で終える） */
function needSecondPass(first) {
  const r = parseReceipt(first.lines, { today: todayKey(), imageWidth: first.width });
  return !(r.date && r.amount && r.quality.amount >= 3 && r.store && r.rate);
}

async function onScan(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file || st.ocr.running) return;
  const runId = ++st.ocr.runId;
  st.ocr.running = true;
  st.ocr.result = null;
  showOcrStatus('読み取りの準備をしています', 0);
  // 読み取ったレシートの写真は、そのまま経費に付ける
  await addPhotoFiles([file], { quiet: true });
  if (runId !== st.ocr.runId) return; // 写真を付けている間に「やめる」が押された
  try {
    const passes = await readReceipt(file, {
      onProgress: (text, p) => {
        if (runId === st.ocr.runId) showOcrStatus(text, p);
      },
      needMore: needSecondPass,
    });
    if (runId !== st.ocr.runId) return; // 「やめる」が押された
    const today = todayKey();
    const result = mergeParsed(passes.map((p) => parseReceipt(p.lines, { today, imageWidth: p.width })));
    applyOcr(result);
  } catch (err) {
    if (runId !== st.ocr.runId) return;
    logError('レシートの読み取りに失敗', err);
    endOcrStatus();
    $('#exp-ocr-result').hidden = false;
    $('#exp-ocr-warnings').innerHTML = `<li>読み取れませんでした。${escapeHtml(err?.message || String(err))}</li>`;
    $('#exp-ocr-invoice').hidden = true;
    $('#exp-ocr-lines').innerHTML = '';
  } finally {
    if (runId === st.ocr.runId) st.ocr.running = false;
  }
}

function cancelScan() {
  st.ocr.runId++;
  st.ocr.running = false;
  stopOcr();
  endOcrStatus();
  $('#exp-ocr').hidden = true;
  ctx.toast('読み取りをやめました（写真は付いたままです）');
}

/** 読み取った結果を各欄に入れる（見つからなかった欄は変えない） */
function applyOcr(r) {
  const f = st.form;
  const filled = new Set();
  if (r.date) {
    f.day = r.date < todayKey() ? r.date : '';
    filled.add('date');
  }
  if (r.amount) {
    f.amountText = String(r.amount);
    filled.add('amount');
  }
  if (r.store) {
    f.payee = r.store;
    filled.add('payee');
  }
  if (r.memo) {
    f.memo = r.memo;
    filled.add('memo');
  }
  if (r.rate) {
    f.rate = r.rate;
    filled.add('rate');
  }
  if (r.method) {
    f.method = r.method;
    filled.add('method');
  }
  if (r.kind) {
    f.kind = r.kind;
    filled.add('kind');
  }
  f.invoiceNo = r.invoiceNo || '';
  f.filled = filled;
  st.ocr.result = { texts: r.texts, roles: r.roles, warnings: r.warnings, invoiceNo: r.invoiceNo };
  st.ocr.selected = -1;
  renderForm();
  endOcrStatus();
  renderOcrResult();
  log(`レシート読み取り結果 date=${r.date || '-'} amount=${r.amount || '-'} rate=${r.rate || '-'} method=${r.method || '-'} store=${r.store ? 'あり' : 'なし'} items=${r.items.length}`);
}

const ROLE_LABELS = { store: '店名', date: '日付', item: '商品', total: '合計', tax: '税', pay: '支払い' };

function renderOcrResult() {
  const r = st.ocr.result;
  if (!r) return;
  $('#exp-ocr').hidden = false;
  $('#exp-ocr-result').hidden = false;
  $('#exp-ocr-warnings').innerHTML = r.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('');
  const inv = $('#exp-ocr-invoice');
  inv.hidden = !r.invoiceNo;
  inv.textContent = r.invoiceNo ? `登録番号 ${r.invoiceNo}（インボイスの発行事業者の番号。経費の記録に残します）` : '';
  $('#exp-ocr-lines').innerHTML = r.texts
    .map((t, i) => {
      if (!t.trim()) return '';
      const sel = st.ocr.selected === i;
      const actions = sel ? lineActions(t) : '';
      return `<li data-line="${i}" class="${sel ? 'selected' : ''}">
        <div class="ocr-line">${r.roles[i] ? `<span class="badge">${ROLE_LABELS[r.roles[i]]}</span>` : ''}<span>${escapeHtml(t)}</span></div>
        ${actions}
      </li>`;
    })
    .join('');
}

/** 行を押したときに出す「○○にする」のボタン（その行から読めるものだけ） */
function lineActions(text) {
  const btns = [
    ['payee', '支払先にする'],
    ['memo', '内容にする'],
    ['memo-add', '内容に足す'],
  ];
  if (lastAmount(text)) btns.push(['amount', `金額にする（${yen(lastAmount(text).value)}）`]);
  if (findDate([text], todayKey())) btns.push(['date', '日付にする']);
  return `<div class="ocr-actions">${btns.map(([k, label]) => `<button type="button" class="btn small" data-ocr-act="${k}">${escapeHtml(label)}</button>`).join('')}</div>`;
}

/** 行の文字から、金額や電話番号を除いた名前の部分 */
function namePart(text) {
  const amt = lastAmount(text);
  let s = amt ? text.slice(0, amt.at) : text;
  s = s.replace(/(TEL|電話)?\s*[:：;]?\s*\d{2,4}-\d{2,4}-\d{3,4}.*$/, '');
  return s.replace(/[¥YWVyvwfF*ャぞギ\\]{0,2}\s*$/, '').trim();
}

function onOcrLineClick(e) {
  const r = st.ocr.result;
  if (!r) return;
  const act = e.target.closest('[data-ocr-act]');
  const li = e.target.closest('[data-line]');
  if (!li) return;
  const i = Number(li.dataset.line);
  if (!act) {
    st.ocr.selected = st.ocr.selected === i ? -1 : i;
    renderOcrResult();
    return;
  }
  const text = r.texts[i];
  const f = st.form;
  const kind = act.dataset.ocrAct;
  if (kind === 'payee') {
    f.payee = namePart(text);
    f.filled.add('payee');
  } else if (kind === 'memo') {
    f.memo = namePart(text);
    f.filled.add('memo');
  } else if (kind === 'memo-add') {
    f.memo = [f.memo, namePart(text)].filter(Boolean).join('・');
    f.filled.add('memo');
  } else if (kind === 'amount') {
    f.amountText = String(lastAmount(text).value);
    f.filled.add('amount');
  } else if (kind === 'date') {
    const d = findDate([text], todayKey());
    f.day = d < todayKey() ? d : '';
    f.filled.add('date');
  }
  st.ocr.selected = -1;
  renderForm();
  renderOcrResult();
  ctx.toast('入れ直しました');
}

function renderFormPhotos() {
  for (const u of formUrls) URL.revokeObjectURL(u);
  formUrls.clear();
  const box = $('#exp-photos');
  box.innerHTML = st.form.photos
    .map((p) => {
      if (!p.thumb) return `<span class="photo-thumb other" title="別の端末で撮った写真">別の端末<button type="button" class="photo-del" data-photo-del="${escapeHtml(p.id)}" aria-label="写真を外す">✕</button></span>`;
      const url = URL.createObjectURL(p.thumb);
      formUrls.add(url);
      return `<span class="photo-thumb"><img src="${url}" alt="レシート写真" data-photo-view="${escapeHtml(p.id)}"><button type="button" class="photo-del" data-photo-del="${escapeHtml(p.id)}" aria-label="写真を外す">✕</button></span>`;
    })
    .join('');
  box.hidden = !st.form.photos.length;
}

function resetForm() {
  const f = st.form;
  st.form = newForm({ day: f.day, kind: f.kind, rate: f.rate, method: f.method });
  if (!st.ocr.running) {
    st.ocr.result = null;
    $('#exp-ocr').hidden = true;
  }
  renderForm();
}

// ───────── レシート写真 ─────────

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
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

/** 長い辺を max にそろえた JPEG を作る（写真の向きはブラウザが EXIF に合わせて描く） */
async function shrink(img, max, quality) {
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  const scale = Math.min(1, max / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  g.drawImage(img, 0, 0, w, h);
  const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を作れませんでした'))), 'image/jpeg', quality));
  // iPhone はキャンバスのメモリが少ないので、使い終わったらすぐ小さくする
  canvas.width = 0;
  canvas.height = 0;
  return blob;
}

async function onPickPhotos(e) {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (!files.length) return;
  await addPhotoFiles(files);
}

/** 写真を縮めて、入力中の経費に付ける */
async function addPhotoFiles(files, { quiet = false } = {}) {
  const room = MAX_PHOTOS - st.form.photos.length;
  if (room <= 0) {
    ctx.toast(`写真は1件に${MAX_PHOTOS}枚までです`);
    return;
  }
  if (!quiet) ctx.toast('写真を読み込んでいます…');
  let added = 0;
  for (const file of files.slice(0, room)) {
    try {
      const img = await loadImage(file);
      const image = await shrink(img, IMAGE_MAX, IMAGE_QUALITY);
      const thumb = await shrink(img, THUMB_MAX, THUMB_QUALITY);
      st.form.photos.push({ id: newId(), image, thumb, isNew: true, local: true });
      added++;
    } catch (err) {
      logError('レシート写真の読み込みに失敗', err);
      ctx.toast('読み込めない写真がありました');
    }
  }
  if (added) log(`レシート写真を追加 ${added}枚`);
  renderFormPhotos();
  if (added && !quiet) ctx.toast(`写真を${added}枚追加しました`);
}

function onFormPhotoClick(e) {
  const del = e.target.closest('[data-photo-del]');
  if (del) {
    const id = del.dataset.photoDel;
    const p = st.form.photos.find((x) => x.id === id);
    st.form.photos = st.form.photos.filter((x) => x.id !== id);
    if (p && !p.isNew && p.local) st.form.removed.push(id);
    renderFormPhotos();
    return;
  }
  const view = e.target.closest('[data-photo-view]');
  if (view) {
    const p = st.form.photos.find((x) => x.id === view.dataset.photoView);
    if (p?.image) openPhoto(p.image, `receipt_${formDay().replaceAll('-', '')}.jpg`);
    else if (p) openStoredPhoto(p.id);
  }
}

function openPhoto(blob, name) {
  const img = $('#photo-view');
  if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
  const url = URL.createObjectURL(blob);
  img.src = url;
  img.dataset.url = url;
  viewing = { blob, name };
  $('#modal-photo').hidden = false;
}

async function openStoredPhoto(id) {
  try {
    const r = await db.getReceipt(id);
    if (!r?.image) {
      ctx.toast('この写真は別の端末にあります');
      return;
    }
    const exp = st.list.find((e) => e.id === r.expenseId);
    openPhoto(r.image, photoName(exp, 1));
  } catch (err) {
    logError('レシート写真の表示に失敗', err);
  }
}

function closePhoto() {
  const img = $('#photo-view');
  if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
  img.removeAttribute('src');
  delete img.dataset.url;
  viewing = null;
  $('#modal-photo').hidden = true;
}

function photoName(exp, n) {
  if (!exp) return `receipt_${n}.jpg`;
  return `receipt_${exp.dayKey.replaceAll('-', '')}_${exp.amount}yen_${n}.jpg`;
}

/** 写真を共有シートで保存する（「画像を保存」で写真アプリへ、「ファイルに保存」でファイルへ） */
async function sharePhotoFiles(files) {
  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
      log(`レシート写真を共有 ${files.length}枚`);
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
      logError('写真の共有に失敗したためダウンロードに切り替えます', e);
    }
  }
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  log(`レシート写真をダウンロード ${files.length}枚`);
  return true;
}

function shareViewingPhoto() {
  if (!viewing) return;
  sharePhotoFiles([new File([viewing.blob], viewing.name, { type: 'image/jpeg' })]);
}

async function shareMonthPhotos() {
  const files = [];
  for (const exp of monthExpenses()) {
    const receipts = await db.getReceiptsOf(exp.id);
    receipts.forEach((r, i) => {
      if (r.image) files.push(new File([r.image], photoName(exp, i + 1), { type: 'image/jpeg' }));
    });
  }
  if (!files.length) {
    ctx.toast('この月の、この端末にあるレシート写真はありません');
    return;
  }
  await sharePhotoFiles(files);
}

// ───────── 登録・修正・削除 ─────────

async function saveExpense() {
  const f = st.form;
  const amount = Number(f.amountText || 0);
  if (st.saving || !(amount > 0)) return;
  if (f.kind === 'tool' && amount >= ASSET_NOTICE_AMOUNT) {
    const ok = confirm(`${yen(amount)} の工具・備品です。\n\n10万円以上の物は、消耗品費ではなく固定資産（減価償却）として扱う場合があります。freeeでの扱いは税理士・税務署に確認してください。\n\nこのまま登録しますか？`);
    if (!ok) return;
  }
  const editing = f.editingId ? st.list.find((x) => x.id === f.editingId) : null;
  const day = formDay();
  const changedForFreee = !!editing && (editing.dayKey !== day || editing.kind !== f.kind || editing.amount !== amount || editing.taxRate !== f.rate || editing.method !== f.method);
  if (editing?.exportedAt && changedForFreee) {
    const ok = confirm('この経費は、freee用CSVに書き出し済みです。\n直した内容は、freee会計でも手で直してください（書き出し画面に「書き出し後に修正」と出ます）。\n\n保存しますか？');
    if (!ok) return;
  }

  const id = editing ? editing.id : newId();
  const now = new Date();
  const dev = deviceId();
  const exp = {
    id,
    createdAt: editing ? editing.createdAt : now.toISOString(),
    updatedAt: now.getTime(),
    dayKey: day,
    kind: f.kind,
    memo: f.memo.trim(),
    payee: f.payee.trim(),
    amount,
    taxRate: f.rate,
    method: f.method,
    // 写真は撮った端末にだけあるので、どの端末の写真かを一緒に持つ
    receipts: f.photos.map((p) => ({ id: p.id, device: p.isNew ? dev : p.device || '' })),
  };
  if (f.invoiceNo) exp.invoiceNo = f.invoiceNo; // レシートから読み取った登録番号（2026-12-13 v1.7.0）
  if (editing?.exportedAt) {
    exp.exportedAt = editing.exportedAt;
    exp.exportedFile = editing.exportedFile || '';
    exp.editedAfterExport = !!editing.editedAfterExport || changedForFreee;
  }
  const newReceipts = f.photos.filter((p) => p.isNew).map((p) => ({ id: p.id, expenseId: id, image: p.image, thumb: p.thumb, createdAt: now.toISOString() }));

  st.saving = true;
  renderAmount();
  try {
    await db.saveExpense(exp, newReceipts, f.removed);
    st.list = [...st.list.filter((x) => x.id !== id), exp];
    log(`経費${editing ? '修正' : '登録'} day=${exp.dayKey} kind=${exp.kind} amount=${amount} method=${exp.method} photos=${exp.receipts.length}`);
    sync.enqueueExpense(exp).catch((e) => logError('経費の同期の送信待ちに追加できませんでした', e));
    ctx.toast(`${editing ? '経費を直しました' : '経費を登録しました'} ${yen(amount)}${day !== todayKey() ? `（${displayDay(day)}）` : ''}`);
    st.month = day.slice(0, 7);
    resetForm();
    renderList();
    ctx.onChanged?.();
  } catch (e) {
    logError('経費の保存に失敗', e);
    alert(`保存に失敗しました。もう一度押してください。\n${e?.message || e}`);
  } finally {
    st.saving = false;
    renderAmount();
  }
}

async function startEdit(id) {
  const exp = st.list.find((x) => x.id === id);
  if (!exp) return;
  let stored = [];
  try {
    stored = await db.getReceiptsOf(id);
  } catch (e) {
    logError('レシート写真の読み込みに失敗', e);
  }
  const byId = new Map(stored.map((r) => [r.id, r]));
  st.form = {
    day: exp.dayKey < todayKey() ? exp.dayKey : '',
    kind: exp.kind,
    rate: exp.taxRate,
    method: exp.method,
    amountText: String(exp.amount),
    memo: exp.memo || '',
    payee: exp.payee || '',
    invoiceNo: exp.invoiceNo || '',
    filled: new Set(),
    photos: (exp.receipts || []).map((r) => {
      const s = byId.get(r.id);
      return { id: r.id, device: r.device || '', image: s?.image || null, thumb: s?.thumb || null, isNew: false, local: !!s };
    }),
    removed: [],
    editingId: id,
  };
  st.ocr.result = null;
  if (!st.ocr.running) $('#exp-ocr').hidden = true;
  renderForm();
  $('#exp-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function deleteExpense(id) {
  const exp = st.list.find((x) => x.id === id);
  if (!exp) return;
  const msg =
    `${displayDay(exp.dayKey)} の経費（${kindOf(exp.kind).label} ${yen(exp.amount)}）を削除しますか？` +
    (exp.exportedAt ? '\n\nこの経費はfreee用CSVに書き出し済みです。freee会計側の取引も削除してください。' : '') +
    ((exp.receipts || []).length ? '\nこの端末にあるレシート写真も消えます。' : '');
  if (!confirm(msg)) return;
  try {
    await db.deleteExpense(id);
    st.list = st.list.filter((x) => x.id !== id);
    log(`経費削除 day=${exp.dayKey} amount=${exp.amount}`);
    sync.recordExpenseDeletion(exp).catch((e) => logError('経費の削除の同期記録に失敗', e));
    if (st.form.editingId === id) resetForm();
    renderList();
    ctx.onChanged?.();
    ctx.toast('経費を削除しました');
  } catch (e) {
    logError('経費の削除に失敗', e);
    alert(`削除に失敗しました。\n${e?.message || e}`);
  }
}

// ───────── 一覧（月ごと） ─────────

function monthExpenses() {
  return st.list
    .filter((e) => e.dayKey.startsWith(st.month))
    .sort((a, b) => b.dayKey.localeCompare(a.dayKey) || (b.createdAt || '').localeCompare(a.createdAt || ''));
}

function moveMonth(step) {
  const [y, m] = st.month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + step, 1));
  st.month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  renderList();
}

async function renderList() {
  const [y, m] = st.month.split('-').map(Number);
  $('#exp-month-label').textContent = `${y}年${m}月`;
  $('#btn-exp-next').disabled = st.month >= todayKey().slice(0, 7);
  const items = monthExpenses();
  const total = items.reduce((s, e) => s + e.amount, 0);
  const byKind = EXPENSE_KINDS.map((k) => [k, items.filter((e) => e.kind === k.id).reduce((s, e) => s + e.amount, 0)]).filter(([, v]) => v > 0);
  $('#exp-summary').innerHTML = items.length
    ? `<div class="exp-total"><span>${items.length}件</span><b>${yen(total)}</b></div>
       <div class="exp-kinds">${byKind.map(([k, v]) => `<span>${escapeHtml(k.label)} ${yen(v)}</span>`).join('')}</div>`
    : '';

  // 写真の縮小画像（この端末にあるものだけ）
  for (const u of listUrls) URL.revokeObjectURL(u);
  listUrls.clear();
  const thumbs = new Map();
  for (const e of items) {
    if (!(e.receipts || []).length) continue;
    try {
      thumbs.set(e.id, await db.getReceiptsOf(e.id));
    } catch {
      /* 読めないときは写真なしで表示する */
    }
  }

  $('#exp-list').innerHTML = items.length
    ? items
        .map((e) => {
          const local = thumbs.get(e.id) || [];
          const others = (e.receipts || []).length - local.length;
          const imgs = local
            .map((r) => {
              const url = URL.createObjectURL(r.thumb || r.image);
              listUrls.add(url);
              return `<img src="${url}" alt="レシート写真" data-view-receipt="${escapeHtml(r.id)}">`;
            })
            .join('');
          const status = e.exportedAt
            ? `<span class="badge ${e.editedAfterExport ? 'changed' : 'done'}">${e.editedAfterExport ? '書き出し後に修正' : '書き出し済み'}</span>`
            : '';
          return `<li class="exp-item" data-id="${escapeHtml(e.id)}">
            <div class="exp-main">
              <div class="exp-top"><span class="exp-day">${escapeHtml(displayDay(e.dayKey))}</span><span class="badge kind-${e.kind}">${escapeHtml(kindOf(e.kind).label)}</span><span class="muted small">${escapeHtml(methodOf(e.method).label)}・${e.taxRate}%</span>${status}</div>
              <div class="exp-memo">${escapeHtml(e.memo || '（内容なし）')}${e.payee ? `<span class="muted">　${escapeHtml(e.payee)}</span>` : ''}</div>
              ${imgs || others > 0 ? `<div class="photo-strip small">${imgs}${others > 0 ? `<span class="muted small">写真${others}枚（別の端末）</span>` : ''}</div>` : ''}
            </div>
            <div class="exp-side">
              <div class="exp-amt">${yen(e.amount)}</div>
              <div class="ctrls">
                <button type="button" class="btn small" data-exp-edit="${escapeHtml(e.id)}">直す</button>
                <button type="button" class="btn small ghost danger" data-exp-del="${escapeHtml(e.id)}">削除</button>
              </div>
            </div>
          </li>`;
        })
        .join('')
    : '<li class="empty">この月の経費はありません</li>';
}

function onListClick(e) {
  const edit = e.target.closest('[data-exp-edit]');
  if (edit) return startEdit(edit.dataset.expEdit);
  const del = e.target.closest('[data-exp-del]');
  if (del) return deleteExpense(del.dataset.expDel);
  const view = e.target.closest('[data-view-receipt]');
  if (view) return openStoredPhoto(view.dataset.viewReceipt);
}

/** 経費の画面を描く（タブを開いたとき） */
export function renderExpenseScreen() {
  renderForm();
  renderList();
}

/** 日付が変わったときなどに、入力欄の「今日」を新しくする */
export function refreshExpenseDate() {
  if (st.form) renderForm();
}

/** ほかの端末の経費が届いたとき */
export async function onExpensesSynced() {
  await loadExpenses();
  if (st.form.editingId && !st.list.some((x) => x.id === st.form.editingId)) {
    resetForm();
    ctx.toast('直していた経費は、ほかの端末で削除されました');
  }
  if (ctx.isActive('expense')) renderList();
  if (ctx.isActive('export')) renderExpenseExport();
}

// ───────── freee 用 CSV（書き出し画面） ─────────

export function renderExpenseExport() {
  const pending = st.list.filter((e) => !e.exportedAt).sort((a, b) => a.dayKey.localeCompare(b.dayKey) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  $('#exp-pending').innerHTML = pending.length
    ? pending
        .map(
          (e) => `<li><label>
            <input type="checkbox" value="${escapeHtml(e.id)}" checked>
            <span>${escapeHtml(displayDay(e.dayKey))}　${escapeHtml(kindOf(e.kind).label)}　${escapeHtml(e.memo || '')}</span>
            <span class="amt">${yen(e.amount)}</span>
          </label></li>`,
        )
        .join('')
    : '<li class="empty">未書き出しの経費はありません</li>';
  $('#btn-exp-build-csv').disabled = pending.length === 0;

  const exported = st.list.filter((e) => e.exportedAt).sort((a, b) => b.dayKey.localeCompare(a.dayKey));
  const edited = exported.filter((e) => e.editedAfterExport).length;
  $('#exp-exported-summary').textContent = `書き出し済みの経費 ${exported.length}件${edited ? `（書き出し後に修正 ${edited}件）` : ''}`;
  if (edited) $('#exp-exported').closest('details').open = true;
  $('#exp-exported').innerHTML = exported.length
    ? exported
        .map(
          (e) => `<li>
            <span class="grow"><b>${escapeHtml(displayDay(e.dayKey))}</b>　${escapeHtml(kindOf(e.kind).label)}　${yen(e.amount)}
              ${e.editedAfterExport ? '<span class="badge changed">書き出し後に修正</span>' : ''}
              <br><span class="muted small">${escapeHtml(e.exportedAt || '')} に書き出し</span></span>
            ${e.editedAfterExport ? `<button type="button" class="btn small" data-exp-resolve="${escapeHtml(e.id)}">修正済みにする</button>` : ''}
            <button type="button" class="btn small ghost" data-exp-unexport="${escapeHtml(e.id)}">未書き出しに戻す</button>
          </li>`,
        )
        .join('')
    : '<li class="empty">まだありません</li>';
}

function prepareExpenseCsv(ids) {
  const chosen = st.list.filter((e) => ids.includes(e.id));
  const warn = $('#exp-csv-warning');
  warn.hidden = true;
  if (!chosen.length) {
    ctx.toast('書き出す経費を選んでください');
    return;
  }
  const settings = ctx.settings();
  const missing = expenseMissingSettings(settings, chosen);
  if (missing.length) {
    warn.textContent = `設定画面の「経費の書き出しの設定」で、次の項目を入力してください：${missing.join('、')}`;
    warn.hidden = false;
    return;
  }
  const rows = buildExpenseFreeeRows(chosen, settings);
  const header = rows[0];
  const col = (name) => header.indexOf(name);
  const show = ['発生日', '勘定科目', '税区分', '金額', '決済口座', '備考'];
  const total = chosen.reduce((s, e) => s + e.amount, 0);
  $('#exp-csv-preview').innerHTML = `<table>
      <thead><tr>${show.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows
        .slice(1)
        .map((r) => `<tr>${show.map((h) => `<td class="${h === '金額' ? 'num' : ''}">${h === '金額' ? yen(r[col(h)]) : escapeHtml(r[col(h)])}</td>`).join('')}</tr>`)
        .join('')}</tbody>
      <tfoot><tr><td colspan="3">${chosen.length}件</td><td class="num"><b>${yen(total)}</b></td><td colspan="2"></td></tr></tfoot>
    </table>`;
  st.pendingCsv = { csv: toCsv(rows), filename: expenseFileName(chosen), ids: chosen.map((e) => e.id) };
  $('#exp-csv-result').hidden = false;
  $('#exp-csv-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function shareExpenseCsv() {
  const p = st.pendingCsv;
  if (!p) return;
  const ok = await ctx.saveFile(p.filename, p.csv, 'text/csv');
  if (!ok) {
    ctx.toast('キャンセルしました（書き出し済みにはしていません）');
    return;
  }
  const exportedAt = `${jstTimestamp()} JST`;
  const now = Date.now();
  const updated = st.list.filter((e) => p.ids.includes(e.id)).map((e) => ({ ...e, exportedAt, exportedFile: p.filename, editedAfterExport: false, updatedAt: now }));
  try {
    await db.putExpenses(updated);
    const byId = new Map(updated.map((e) => [e.id, e]));
    st.list = st.list.map((e) => byId.get(e.id) || e);
    for (const e of updated) sync.enqueueExpense(e).catch((err) => logError('経費の書き出しの印の同期に失敗', err));
    log(`経費のfreee用CSV書き出し ${p.filename} count=${updated.length}`);
  } catch (e) {
    logError('経費の書き出し記録の保存に失敗', e);
  }
  st.pendingCsv = null;
  $('#exp-csv-result').hidden = true;
  renderExpenseExport();
  ctx.toast('保存しました。freee会計で取り込んでください');
}

async function updateExpense(id, patch, message) {
  const exp = st.list.find((x) => x.id === id);
  if (!exp) return;
  const next = { ...exp, ...patch, updatedAt: Date.now() };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
  await db.putExpenses([next]);
  st.list = st.list.map((x) => (x.id === id ? next : x));
  sync.enqueueExpense(next).catch((e) => logError('経費の同期に失敗', e));
  renderExpenseExport();
  ctx.toast(message);
}

async function onExportedClick(e) {
  const resolve = e.target.closest('[data-exp-resolve]');
  if (resolve) {
    await updateExpense(resolve.dataset.expResolve, { editedAfterExport: false }, '修正済みにしました');
    return;
  }
  const un = e.target.closest('[data-exp-unexport]');
  if (un) {
    if (!confirm('この経費を「未書き出し」に戻しますか？\nfreee会計に取り込めなかったときに使います（取り込めている場合は、もう一度書き出すと二重になります）。')) return;
    await updateExpense(un.dataset.expUnexport, { exportedAt: undefined, exportedFile: undefined, editedAfterExport: undefined }, '未書き出しに戻しました');
  }
}

/** 経費の一覧CSV（月ごと・帳簿の控え） */
async function saveExpenseListCsv() {
  const month = $('#detail-month').value || todayKey().slice(0, 7);
  const items = st.list.filter((e) => e.dayKey.startsWith(month));
  if (!items.length) {
    ctx.toast('その月の経費はありません');
    return;
  }
  await ctx.saveFile(`keihi_${month.replace('-', '')}.csv`, buildExpenseListCsv(items, ctx.settings()), 'text/csv');
}

/** 書き出し画面の「CSV作成済み」を取り消す（ほかの端末から経費が届いたときなど） */
export function clearPendingExpenseCsv() {
  st.pendingCsv = null;
  $('#exp-csv-result').hidden = true;
}
