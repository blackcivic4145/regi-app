// かんたんレジ 画面の動き
// 理由: レジ入力 → お会計（お預かり・お釣り）→ 保存 → 履歴 → freee用CSVの書き出し までを
//       オフラインの iPad だけで完結させるため。サーバーとの通信は一切行わない
// 変更日: 2026-12-13

import { db } from './db.js';
import { dayKey, jstTime, jstTimestamp, displayDay, yen, log, logError, escapeHtml, newId, toCsv } from './util.js';
import { DEFAULT_SETTINGS, loadSettings, saveSettings, loadPresets, savePresets, loadMode, saveMode } from './settings.js';
import { summarizeByDay, missingSettings, buildFreeeRows, freeeFileName, buildDetailCsv, buildBackup, parseBackup } from './export.js';
import { loadCategories, saveCategories, makeMajor, makeMinor, resolveCategory, categoryLabel, aggregateByCategory, buildSlices, PALETTE_SIZE } from './categories.js';
import { donutSvg, shareTable } from './chart.js';
// iCloud 自動同期（2026-12-13 v1.4.0 追加）
import * as sync from './sync.js';
// 経費（2026-12-13 v1.6.0 追加）
import { initExpenses, loadExpenses, getExpenses, renderExpenseScreen, renderExpenseExport, onExpensesSynced, refreshExpenseDate } from './expenses.js';
// 100件のテストデータ（2026-12-20 v1.12.0 追加）
import { TEST_DATA_URL, TEST_TAG, isTestSale, isTestId, convertTestData, mergeById, withoutTest } from './testdata.js';
// イベント（2026-12-15 v1.8.0 追加）
import { loadEvents, saveEvents, normalizeEvents, loadCurrentEvent, saveCurrentEvent, eventName, summarizeByEvent, sortEvents, kindOf, saleKind, KIND_LABEL } from './events.js';

const APP_VERSION = '1.12.0';
/** 金額の最大桁数（9,999,999円まで）。打ち間違いで桁が増えすぎるのを防ぐ */
const MAX_DIGITS = 7;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  sales: [], // 保存済みの会計
  exports: new Map(), // dayKey → 書き出し記録
  settings: loadSettings(),
  presets: loadPresets(),
  categories: loadCategories(), // [{ id, name, children: [{ id, name }] }]（2026-12-13 追加）
  mode: loadMode(), // 'register'（レジ）／'entry'（売上入力）（2026-12-13 v1.5.0 追加）
  entryDay: '', // 売上入力モードで選んだ売上日（空なら今日）（2026-12-13 v1.5.0 追加）
  majorId: '', // レジで選んでいる大カテゴリー（税率と同じく、追加しても選んだまま）
  minorId: '',
  graph: { from: '', to: '', selectedMajor: null, selectedMinor: null },
  // イベント（2026-12-15 v1.8.0 追加）
  events: loadEvents(), // [{ id, name, createdAt }]
  currentEvent: loadCurrentEvent(), // この端末で今選んでいるイベント { id, since } または null
  historyView: 'day', // 売上履歴の表示 'day'（日付別）／'event'（イベント別）／'net'（ネット別、2026-12-20 v1.11.0）
  historyMonth: dayKey().slice(0, 7), // 売上履歴で見ている月 'YYYY-MM'（2026-12-19 v1.9.0）
  selectedEvent: null,
  eventPicker: { mode: 'register', saleId: null }, // イベントの選択画面を開いた目的（'register' 今のイベント／'sale' 会計の付け直し）
  cart: [], // { id, name, unitPrice, quantity, taxRate }
  priceText: '',
  quantity: 1,
  taxRate: 10,
  receivedText: '',
  saving: false,
  tab: 'register',
  selectedDay: null,
  pendingCsv: null, // { csv, filename, days }
};

// ───────────────────────── 共通 ─────────────────────────

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

/** テンキー入力を文字列に反映する（先頭の0は詰める・桁数上限あり） */
function applyKey(text, key) {
  if (key === 'back') return text.slice(0, -1);
  if (key === 'clear') return '';
  const next = (text + key).replace(/^0+/, '');
  return next.length > MAX_DIGITS ? text : next;
}

/**
 * テンキーを作る（4列：右端に ⌫・C と、2段ぶんの実行キー）
 * 理由: iPad のソフトウェアキーボードは画面の半分近くを隠すため、金額はアプリ内のテンキーで打つ
 */
function buildKeypad(container, { actionId, actionLabel, onKey, onAction }) {
  const keys = [
    ['7'], ['8'], ['9'], ['back', '⌫', 'key-fn'],
    ['4'], ['5'], ['6'], ['clear', 'C', 'key-fn'],
    ['1'], ['2'], ['3'], ['action'],
    ['0', '0', 'key-zero'], ['00'],
  ];
  container.innerHTML = keys
    .map(([k, label, cls]) =>
      k === 'action'
        ? `<button type="button" class="key-action" id="${actionId}" disabled>${actionLabel}</button>`
        : `<button type="button" data-key="${k}" class="${cls || ''}" aria-label="${k === 'back' ? '1文字消す' : k === 'clear' ? 'クリア' : k}">${label ?? k}</button>`,
    )
    .join('');
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.id === actionId) onAction();
    else onKey(btn.dataset.key);
  });
}

/**
 * ファイルを保存・共有する
 * iPad では共有シート（「ファイル」に保存・AirDrop など）を優先し、使えない環境ではダウンロードにする
 * @returns {Promise<boolean>} 保存できたら true、キャンセルなら false
 */
async function saveFile(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const file = new File([blob], filename, { type: mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      log(`ファイル共有 ${filename}`);
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
      logError('共有に失敗したためダウンロードに切り替えます', e);
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  log(`ファイルダウンロード ${filename}`);
  return true;
}

function cartTotals() {
  const byRate = {};
  let total = 0;
  for (const item of state.cart) {
    const sub = item.unitPrice * item.quantity;
    total += sub;
    byRate[item.taxRate] = (byRate[item.taxRate] || 0) + sub;
  }
  return { total, byRate };
}

function taxLabel(rate) {
  return rate === 8 ? '8%（軽）' : '10%';
}

// ───────────────────────── レジ ─────────────────────────

function updatePriceUI() {
  $('#price-display').textContent = yen(Number(state.priceText || 0));
  $('#qty').textContent = String(state.quantity);
  $$('#tax-seg button').forEach((b) => b.classList.toggle('on', Number(b.dataset.rate) === state.taxRate));
  const addBtn = $('#btn-add');
  if (addBtn) addBtn.disabled = !(Number(state.priceText) > 0);
}

const NO_CATEGORY = Object.freeze({ majorId: '', majorName: '', minorId: '', minorName: '' });

function addToCart(name, unitPrice, quantity, taxRate, cat = NO_CATEGORY) {
  // 同じ品名・単価・税率・カテゴリーの商品は1行にまとめて数量を増やす
  const same = state.cart.find(
    (i) => i.name === name && i.unitPrice === unitPrice && i.taxRate === taxRate && i.majorId === cat.majorId && i.minorId === cat.minorId,
  );
  if (same) same.quantity = Math.min(same.quantity + quantity, 999);
  else state.cart.push({ id: newId(), name, unitPrice, quantity, taxRate, ...cat });
  renderCart(true);
}

/** 大カテゴリーの色（設定画面の並び順で固定）。カテゴリーなし・9番目以降は null */
function majorColorVar(majorId) {
  const i = state.categories.findIndex((m) => m.id === majorId);
  return i >= 0 && i < PALETTE_SIZE ? `var(--series-${i + 1})` : null;
}

/**
 * 大・中カテゴリーの選択欄を作る（レジ画面とよく使う商品の登録欄で共用）
 * 理由: 大カテゴリーを選ぶと、その中の中カテゴリーだけが選べるようにするため
 */
function fillCategorySelects(majorSel, minorSel, majorId, minorId) {
  majorSel.innerHTML =
    '<option value="">未分類</option>' +
    state.categories.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join('');
  const major = state.categories.find((m) => m.id === majorId);
  majorSel.value = major ? major.id : '';
  const children = major ? major.children : [];
  minorSel.innerHTML =
    `<option value="">${major ? '（中カテゴリーなし）' : '—'}</option>` +
    children.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
  minorSel.value = children.some((c) => c.id === minorId) ? minorId : '';
  minorSel.disabled = children.length === 0;
}

function renderRegisterCategories() {
  // 2026-12-13 v1.2.2: カテゴリーが1つもなくても欄は常に表示する（その場合は「未分類」だけが選べる）
  // 削除されたカテゴリーを選んだままにならないよう、選択値を正しい値に合わせ直す
  const cat = resolveCategory(state.categories, state.majorId, state.minorId);
  state.majorId = cat.majorId;
  state.minorId = cat.minorId;
  fillCategorySelects($('#in-major'), $('#in-minor'), state.majorId, state.minorId);
}

function onAddManual() {
  const price = Number(state.priceText || 0);
  if (!(price > 0)) return;
  const input = $('#in-name');
  const name = input.value.trim() || '商品';
  addToCart(name, price, state.quantity, state.taxRate, resolveCategory(state.categories, state.majorId, state.minorId));
  // 税率とカテゴリーは同じ種類の商品が続くことが多いので、あえて戻さない
  input.value = '';
  state.priceText = '';
  state.quantity = 1;
  updatePriceUI();
}

function renderPresets() {
  const box = $('#presets');
  box.innerHTML = state.presets
    .map(
      (p) =>
        `<button type="button" class="preset-btn" data-preset="${escapeHtml(p.id)}"${majorColorVar(p.majorId) ? ` style="--cat-color: ${majorColorVar(p.majorId)}"` : ''}>${escapeHtml(p.name)}<small>${yen(p.price)}${p.taxRate === 8 ? '・軽' : ''}</small></button>`,
    )
    .join('');
}

function renderCart(scrollToEnd = false) {
  const list = $('#cart-list');
  if (!state.cart.length) {
    list.innerHTML = '<li class="empty">商品がありません<small>使い方は右上の「使い方」から見られます</small></li>';
  } else {
    list.innerHTML = state.cart
      .map(
        (item) => `
        <li class="cart-item" data-id="${item.id}">
          <div>
            <div class="name">${escapeHtml(item.name)}</div>
            <div class="meta">${yen(item.unitPrice)} × ${item.quantity}　税${taxLabel(item.taxRate)}</div>
            ${categoryLabel(item) ? `<div class="cat">${escapeHtml(categoryLabel(item))}</div>` : ''}
          </div>
          <div>
            <div class="sub">${yen(item.unitPrice * item.quantity)}</div>
            <div class="ctrls">
              <button type="button" class="btn small" data-cart="dec" aria-label="数量を減らす">−</button>
              <button type="button" class="btn small" data-cart="inc" aria-label="数量を増やす">＋</button>
              <button type="button" class="btn small danger" data-cart="del" aria-label="削除">✕</button>
            </div>
          </div>
        </li>`,
      )
      .join('');
    if (scrollToEnd) list.scrollTop = list.scrollHeight;
  }
  const { total, byRate } = cartTotals();
  $('#cart-total').textContent = yen(total);
  // 点数（iPhone では合計バーだけが見えるので、追加できたかが分かるように数を出す）2026-12-13 v1.3.0
  const count = state.cart.reduce((n, i) => n + i.quantity, 0);
  $('#cart-count').textContent = count ? `${count}点` : '';
  $('#cart-breakdown').innerHTML = byRate[8]
    ? `<span>10%対象 ${yen(byRate[10] || 0)}</span><span>8%対象 ${yen(byRate[8])}</span>`
    : '';
  $('#btn-checkout').disabled = state.cart.length === 0;
  $('#btn-clear-cart').disabled = state.cart.length === 0;
}

function onCartAction(e) {
  const btn = e.target.closest('button[data-cart]');
  if (!btn) return;
  const id = btn.closest('.cart-item').dataset.id;
  const item = state.cart.find((i) => i.id === id);
  if (!item) return;
  const act = btn.dataset.cart;
  if (act === 'inc') item.quantity = Math.min(item.quantity + 1, 999);
  if (act === 'dec') item.quantity -= 1;
  if (act === 'del' || item.quantity <= 0) state.cart = state.cart.filter((i) => i.id !== id);
  renderCart();
}

// ───────────────────────── 売上入力モード（2026-12-13 v1.5.0 追加） ─────────────────────────
// 理由: お釣りを計算せずに売上だけを記録したいときのため。入れ方はレジと同じで、
//       「会計へ進む」の代わりに「売上を記録」で保存する。売上日を選べば、後からまとめて入力もできる

/** 売上入力モードで記録する日（選んだ日が今日より前ならその日、それ以外は今日） */
function entryDay() {
  const today = dayKey(new Date());
  return state.entryDay && state.entryDay < today ? state.entryDay : today;
}

/** "2026-12-10" → "12/10" */
function shortDay(key) {
  const [, m, d] = key.split('-').map(Number);
  return `${m}/${d}`;
}

/** モードに合わせて、売上日の欄と下のボタンの文字を切り替える */
function applyMode() {
  const entry = state.mode === 'entry';
  document.body.classList.toggle('mode-entry', entry);
  $('#entry-bar').hidden = !entry;
  const btn = $('#btn-checkout');
  if (!entry) {
    btn.textContent = '会計へ進む';
    return;
  }
  const today = dayKey(new Date());
  const day = entryDay();
  const past = day !== today;
  const input = $('#entry-date');
  input.max = today;
  if (input.value !== day) input.value = day;
  $('#entry-bar').classList.toggle('past', past);
  $('#btn-entry-today').hidden = !past;
  const exported = state.exports.has(day);
  $('#entry-note').textContent = past ? `${displayDay(day)}の売上として記録します${exported ? '（書き出し済みの日）' : ''}` : '今日の売上として記録します';
  btn.innerHTML = past ? `売上を記録 <small>${escapeHtml(shortDay(day))}分</small>` : '売上を記録';
}

function onEntryDateChange(e) {
  const v = e.target.value;
  const today = dayKey(new Date());
  // 空（消去）や未来の日付は今日にする（未来の売上は記録しない）
  state.entryDay = /^\d{4}-\d{2}-\d{2}$/.test(v) && v < today ? v : '';
  if (v > today) toast('今日より後の日付は選べません');
  applyMode();
}

function onModeChange(e) {
  const mode = e.target.value === 'entry' ? 'entry' : 'register';
  state.mode = mode;
  state.entryDay = '';
  saveMode(mode);
  applyMode();
  log(`モード切り替え mode=${mode}`);
  toast(mode === 'entry' ? '売上入力モードにしました（お釣りの計算をしません）' : 'レジモードにしました');
}

/** 「売上を記録」：お預かり・お釣りの画面を出さずに、カートの内容を1件の売上として保存する */
async function recordEntry() {
  if (state.saving || !state.cart.length) return;
  const { total } = cartTotals();
  const today = dayKey(new Date());
  const day = entryDay();
  if (day !== today) {
    const exported = state.exports.has(day);
    const msg =
      `${displayDay(day)}の売上として ${yen(total)} を記録しますか？` +
      (exported ? '\n\nこの日はfreee用CSVに書き出し済みです。記録すると、書き出し画面で「書き出し後に変更あり」になります。' : '');
    if (!confirm(msg)) return;
  }

  state.saving = true;
  $('#btn-checkout').disabled = true;
  const now = new Date();
  const sale = {
    id: newId(),
    createdAt: now.toISOString(),
    dayKey: day,
    time: jstTime(now),
    total,
    // 売上入力ではお預かりを受け取っていないので、お預かり＝合計・お釣り0円として持つ（以前の版の画面・集計とも食い違わないように）
    received: total,
    change: 0,
    mode: 'entry',
    ...(day !== today ? { enteredDay: today } : {}),
    ...currentEventField(), // イベント（2026-12-15 v1.8.0）
    lines: state.cart.map((i) => ({
      name: i.name,
      unitPrice: i.unitPrice,
      quantity: i.quantity,
      taxRate: i.taxRate,
      majorId: i.majorId || '',
      majorName: i.majorName || '',
      minorId: i.minorId || '',
      minorName: i.minorName || '',
    })),
  };
  try {
    await db.addSale(sale);
    state.sales.push(sale);
    log(`売上入力 day=${sale.dayKey} total=${total} lines=${sale.lines.length}${sale.enteredDay ? ` entered=${sale.enteredDay}` : ''}${sale.event ? ' event=あり' : ''}`);
    sync.enqueueSale(sale).catch((e) => logError('同期の送信待ちに追加できませんでした', e));
    state.cart = [];
    renderCart();
    updateTodaySummary();
    toast(`売上を記録しました ${yen(total)}${day !== today ? `（${shortDay(day)}）` : ''}`);
  } catch (e) {
    logError('売上の保存に失敗', e);
    alert(`保存に失敗しました。もう一度「売上を記録」を押してください。\n${e?.message || e}`);
  } finally {
    state.saving = false;
    renderCart();
    applyMode();
  }
}

// ───────────────────────── お会計 ─────────────────────────

function openCheckout() {
  if (!state.cart.length) return;
  $('#in-name').blur();
  state.receivedText = '';
  $('#checkout-input').hidden = false;
  $('#checkout-done').hidden = true;
  $('#modal-checkout').hidden = false;
  updateCheckoutUI();
}

function closeCheckout() {
  $('#modal-checkout').hidden = true;
}

function updateCheckoutUI() {
  const { total } = cartTotals();
  const received = Number(state.receivedText || 0);
  const change = received - total;
  $('#co-total').textContent = yen(total);
  $('#co-received').textContent = yen(received);
  const row = $('.change-row');
  const confirmBtn = $('#btn-confirm');
  if (!state.receivedText) {
    $('#co-change-label').textContent = 'お釣り';
    $('#co-change').textContent = '—';
    row.classList.remove('short');
    confirmBtn.disabled = true;
  } else if (change < 0) {
    $('#co-change-label').textContent = '不足';
    $('#co-change').textContent = yen(-change);
    row.classList.add('short');
    confirmBtn.disabled = true;
  } else {
    $('#co-change-label').textContent = 'お釣り';
    $('#co-change').textContent = yen(change);
    row.classList.remove('short');
    confirmBtn.disabled = state.saving;
  }
}

function onQuick(e) {
  const btn = e.target.closest('button[data-quick]');
  if (!btn) return;
  const { total } = cartTotals();
  const q = btn.dataset.quick;
  // 「ちょうど」は合計と同額、お札ボタンは今の金額に足していく（1万円＋千円のような受け取りにも対応）
  const next = q === 'exact' ? total : Number(state.receivedText || 0) + Number(q);
  if (String(next).length <= MAX_DIGITS) state.receivedText = String(next);
  updateCheckoutUI();
}

async function confirmSale() {
  if (state.saving) return;
  const { total } = cartTotals();
  const received = Number(state.receivedText || 0);
  const change = received - total;
  if (!state.cart.length || !state.receivedText || change < 0) return;

  // 二度押しで同じ会計が2件保存されないよう、保存中はボタンを止める
  state.saving = true;
  $('#btn-confirm').disabled = true;

  const now = new Date();
  const sale = {
    id: newId(),
    createdAt: now.toISOString(),
    dayKey: dayKey(now),
    time: jstTime(now),
    total,
    received,
    change,
    ...currentEventField(), // イベント（2026-12-15 v1.8.0）
    lines: state.cart.map((i) => ({
      name: i.name,
      unitPrice: i.unitPrice,
      quantity: i.quantity,
      taxRate: i.taxRate,
      // カテゴリーはIDとその時点の名前を両方保存する（あとで名前を変えても過去の売上が読めるように）
      majorId: i.majorId || '',
      majorName: i.majorName || '',
      minorId: i.minorId || '',
      minorName: i.minorName || '',
    })),
  };

  try {
    await db.addSale(sale);
    state.sales.push(sale);
    log(`会計確定 day=${sale.dayKey} total=${total} received=${received} change=${change} lines=${sale.lines.length}${sale.event ? ' event=あり' : ''}`);
    // iCloud へ送る（2026-12-13 v1.4.0）。会計の保存は済んでいるので、ここで失敗しても会計は止めない
    sync.enqueueSale(sale).catch((e) => logError('同期の送信待ちに追加できませんでした', e));
    state.cart = [];
    renderCart();
    updateTodaySummary();
    $('#done-change').textContent = yen(change);
    $('#done-total').textContent = yen(total);
    $('#done-received').textContent = yen(received);
    $('#checkout-input').hidden = true;
    $('#checkout-done').hidden = false;
  } catch (e) {
    logError('会計の保存に失敗', e);
    alert(`保存に失敗しました。もう一度「確定」を押してください。\n${e?.message || e}`);
  } finally {
    state.saving = false;
    updateCheckoutUI();
  }
}

// ───────────────────────── 上部の表示 ─────────────────────────

function updateTodaySummary() {
  const key = dayKey();
  const today = state.sales.filter((s) => s.dayKey === key);
  const total = today.reduce((sum, s) => sum + s.total, 0);
  $('#today-summary').textContent = `本日 ${today.length}件 ${yen(total)}`;
}

function updateNetStatus() {
  const el = $('#net-status');
  el.textContent = navigator.onLine ? 'オンライン' : 'オフライン';
  el.classList.toggle('online', navigator.onLine);
}

// ───────────────────────── 売上履歴 ─────────────────────────

function exportStatus(day) {
  const rec = state.exports.get(day.dayKey);
  if (!rec) return { cls: 'pending', label: '未書き出し' };
  if (rec.total !== day.total) return { cls: 'changed', label: '書き出し後に変更あり' };
  return { cls: 'done', label: '書き出し済み' };
}

function renderHistory() {
  // 日付別とイベント別の切り替え（2026-12-15 v1.8.0）
  for (const b of $$('#history-view button')) b.classList.toggle('on', b.dataset.view === state.historyView);
  $('#month-panel').hidden = state.historyView !== 'day'; // 月の売上とカレンダーは日付別のときだけ
  if (state.historyView !== 'day') {
    renderEventHistory(state.historyView);
    return;
  }
  $('#history-list-title').textContent = '日別の売上';
  // 月の売上と、その月の日別の一覧（2026-12-19 v1.9.0）
  const { min, max } = monthRange();
  if (state.historyMonth < min) state.historyMonth = min;
  if (state.historyMonth > max) state.historyMonth = max;
  const month = summarizeMonth(state.historyMonth);
  renderMonthCard(month);
  renderMonthCalendar(month);
  const days = [...month.days.values()].sort((a, b) => b.dayKey.localeCompare(a.dayKey));
  const todayKey = dayKey();
  $('#day-list').innerHTML = days.length
    ? days
        .map((d) => {
          const st = exportStatus(d);
          return `<li><button type="button" class="day-item ${d.dayKey === state.selectedDay ? 'selected' : ''}" data-day="${d.dayKey}">
            <span class="date">${displayDay(d.dayKey)}${d.dayKey === todayKey ? '（今日）' : ''}</span>
            <span class="amount">${yen(d.total)}</span>
            <span class="sub">${d.count}件${d.byRate[8] ? `　8%対象 ${yen(d.byRate[8])}` : ''}</span>
            <span class="badge ${st.cls}">${st.label}</span>
          </button></li>`;
        })
        .join('')
    : `<li class="empty muted">${state.sales.length ? 'この月の会計はありません' : 'まだ会計がありません'}</li>`;
  renderDayDetail();
}

// ───────────────────────── 月の売上（2026-12-19 v1.9.0 追加） ─────────────────────────
// 理由: 毎月の売上を売上履歴でひと目で分かるようにし、左右のスワイプで月を移れるようにするため

/** 'YYYY-MM' を n か月ずらす */
function shiftMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${y}年${m}月`;
}

/** 移れる月の範囲（いちばん古い会計の月〜今月） */
function monthRange() {
  const today = dayKey();
  const first = state.sales.reduce((min, s) => (s.dayKey < min ? s.dayKey : min), today);
  return { min: first.slice(0, 7), max: today.slice(0, 7) };
}

/** 1か月分の集計 */
function summarizeMonth(ym) {
  const sales = state.sales.filter((s) => s.dayKey.slice(0, 7) === ym);
  const days = summarizeByDay(sales);
  const byRate = {};
  let total = 0;
  for (const s of sales) {
    total += s.total;
    for (const l of s.lines) byRate[l.taxRate] = (byRate[l.taxRate] || 0) + l.unitPrice * l.quantity;
  }
  const notExported = [...days.values()].filter((d) => exportStatus(d).cls !== 'done').length;
  return { ym, days, sales, total, count: sales.length, dayCount: days.size, byRate, notExported };
}

function renderMonthCard(m) {
  const { min, max } = monthRange();
  const isThisMonth = m.ym === max;
  $('#month-label').textContent = monthLabel(m.ym);
  $('#btn-month-prev').disabled = m.ym <= min;
  $('#btn-month-next').disabled = m.ym >= max;
  $('#btn-month-now').hidden = isThisMonth;
  const prev = summarizeMonth(shiftMonth(m.ym, -1));
  let compare = '';
  if (isThisMonth) {
    // 今月はまだ途中なので、増減は出さずに先月の1か月分を並べる
    if (prev.total) compare = `先月は1か月で ${yen(prev.total)}`;
  } else if (prev.total && m.total) {
    const diff = m.total - prev.total;
    const pct = Math.round((diff / prev.total) * 100);
    compare = `先月（${yen(prev.total)}）より ${yen(Math.abs(diff))} ${diff >= 0 ? '多い' : '少ない'}（${diff >= 0 ? '+' : '−'}${Math.abs(pct)}%）`;
  }
  const avg = m.dayCount ? Math.round(m.total / m.dayCount) : 0;
  $('#month-body').innerHTML = `
    <div class="month-total"><span>月の売上${isThisMonth ? '（今日まで）' : ''}</span><b>${yen(m.total)}</b></div>
    <div class="month-stats">
      <span>会計 ${m.count}件</span>
      <span>売上のあった日 ${m.dayCount}日</span>
      ${m.dayCount ? `<span>1日平均 ${yen(avg)}</span>` : ''}
    </div>
    ${m.total ? `<div class="month-stats"><span>10%対象 ${yen(m.byRate[10] || 0)}</span>${m.byRate[8] ? `<span>8%対象 ${yen(m.byRate[8])}</span>` : ''}</div>` : ''}
    ${m.total ? `<div class="channel-summary">${channelSummaryHtml(channelTotals(m.sales), true)}</div>` : ''}
    ${compare ? `<div class="month-compare">${compare}</div>` : ''}
    ${m.notExported ? `<div class="month-warn">freee用CSVに書き出していない（または書き出し後に変更のある）日が ${m.notExported}日 あります</div>` : ''}`;
}

// ───────── 月のカレンダー（2026-12-20 v1.10.0 追加） ─────────
// 理由: いつ売れたか（どの曜日がよく売れて、どの曜日が売れていないか）を、カレンダーでひと目で分かるようにするため
// 色: 1色（アクセントの緑）の濃淡5段階。その月でいちばん売れた日を基準に、売上が多いほど濃くする
//     色だけに頼らず、各日に金額も出す。色の段階は dataviz の検証スクリプトで明るさの順と文字のコントラストを確かめた

const WEEKDAYS_MON = ['月', '火', '水', '木', '金', '土', '日']; // 月曜始まり（土日が右に並び、平日と週末を比べやすい）

/** カレンダーのマスに入る短い金額（例: 3,500 / 1.2万 / 15万） */
function compactYen(n) {
  if (n >= 10000) {
    const man = Math.round(n / 1000) / 10;
    return `${man >= 10 ? Math.round(man) : man}万`;
  }
  return n.toLocaleString('ja-JP');
}

/** 'YYYY-MM-DD' の曜日（月曜=0 … 日曜=6） */
function weekdayMon(key) {
  const [y, m, d] = key.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

function renderMonthCalendar(m) {
  const [y, mo] = m.ym.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const today = dayKey();
  const max = Math.max(0, ...[...m.days.values()].map((d) => d.total));
  const lead = weekdayMon(`${m.ym}-01`);
  const byWeekday = Array.from({ length: 7 }, () => ({ total: 0, days: 0 }));
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<span class="cal-cell blank" aria-hidden="true"></span>');
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${m.ym}-${String(d).padStart(2, '0')}`;
    const day = m.days.get(key);
    const wd = weekdayMon(key);
    const cls = [key === today ? 'today' : '', key === state.selectedDay ? 'selected' : ''].filter(Boolean).join(' ');
    if (day && day.total > 0) {
      byWeekday[wd].total += day.total;
      byWeekday[wd].days++;
      // 売上の多さで5段階（その月でいちばん売れた日が5）
      const level = Math.min(5, Math.max(1, Math.ceil((day.total / max) * 5)));
      const label = `${displayDay(key)} ${yen(day.total)}・${day.count}件`;
      cells.push(`<button type="button" class="cal-cell heat-${level} ${cls}" data-cal-day="${key}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">
        <span class="cal-d">${d}</span><span class="cal-amt">${compactYen(day.total)}</span></button>`);
    } else {
      const future = key > today;
      cells.push(`<span class="cal-cell none ${future ? 'future' : ''} ${cls}" aria-label="${escapeHtml(displayDay(key))} 売上なし"><span class="cal-d">${d}</span></span>`);
    }
  }
  while (cells.length % 7) cells.push('<span class="cal-cell blank" aria-hidden="true"></span>');
  // 曜日ごとの合計（その月の分）。長さで比べられるよう、棒で出す
  const wdMax = Math.max(0, ...byWeekday.map((w) => w.total));
  const wdRow = byWeekday
    .map((w, i) => {
      const h = wdMax ? Math.max(w.total ? 8 : 0, Math.round((w.total / wdMax) * 100)) : 0; // 棒の高さ（%）
      const label = `${WEEKDAYS_MON[i]}曜日の合計 ${yen(w.total)}（売上のあった日 ${w.days}日）`;
      return `<div class="cal-wd-total" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">
        <span class="cal-wd-bar"><span style="height:${h}%"></span></span>
        <span class="cal-wd-amt">${w.total ? compactYen(w.total) : '—'}</span>
        <span class="cal-wd-days">${w.days}日</span>
      </div>`;
    })
    .join('');
  const best = max ? [...m.days.values()].find((d) => d.total === max) : null;
  $('#month-calendar').innerHTML = `
    <div class="cal-grid cal-head">${WEEKDAYS_MON.map((w, i) => `<span class="${i >= 5 ? 'weekend' : ''}">${w}</span>`).join('')}</div>
    <div class="cal-grid">${cells.join('')}</div>
    <div class="cal-sub">曜日ごとの合計</div>
    <div class="cal-grid cal-wd">${wdRow}</div>
    ${
      best
        ? `<div class="cal-legend"><span>少ない</span>${[1, 2, 3, 4, 5].map((l) => `<i class="heat-${l}"></i>`).join('')}<span>多い</span><span class="cal-legend-max">いちばん多い日 ${escapeHtml(shortDay(best.dayKey))} ${yen(best.total)}</span></div>`
        : '<div class="cal-legend muted">この月の会計はありません</div>'
    }`;
}

/** 月を移るときに一緒に動かす部分 */
function monthSlideEls() {
  return [$('#month-body'), $('#month-calendar')];
}

/** 月を n か月移る（範囲の外なら、少し揺らして知らせる） */
function moveMonth(n) {
  const els = monthSlideEls();
  const { min, max } = monthRange();
  const next = shiftMonth(state.historyMonth, n);
  for (const el of els) {
    el.classList.remove('slide-next', 'slide-prev', 'bounce');
    el.style.transform = '';
    void el.offsetWidth; // アニメーションをやり直すため
  }
  if (next < min || next > max) {
    for (const el of els) el.classList.add('bounce');
    return;
  }
  state.historyMonth = next;
  // 別の月の日を選んだままにしない
  if (state.selectedDay && state.selectedDay.slice(0, 7) !== next) state.selectedDay = null;
  renderHistory();
  for (const el of els) el.classList.add(n > 0 ? 'slide-next' : 'slide-prev');
}

/** 月の欄と日別の一覧を左右にスワイプして月を移る（左へ払うと次の月、右へ払うと前の月） */
function bindMonthSwipe() {
  // 2026-12-20 v1.10.1: 月の欄を一覧の外（画面の上）に出したので、両方で払えるようにする
  for (const area of [$('#month-panel'), $('#history-list-panel')]) bindSwipeArea(area);
  // カレンダーの日を押すと、その日の会計を出す（2026-12-20 v1.10.0）
  $('#month-calendar').addEventListener('click', (e) => {
    const cell = e.target.closest('[data-cal-day]');
    if (!cell) return;
    state.selectedDay = cell.dataset.calDay;
    renderHistory();
    // 会計の明細はカレンダーの下にあるので、明細までスクロールする（2026-12-20 v1.10.1: iPad でも）
    $('#day-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#btn-month-prev').addEventListener('click', () => moveMonth(-1));
  $('#btn-month-next').addEventListener('click', () => moveMonth(1));
  $('#btn-month-now').addEventListener('click', () => {
    const now = dayKey().slice(0, 7);
    const n = (Number(now.slice(0, 4)) - Number(state.historyMonth.slice(0, 4))) * 12 + Number(now.slice(5)) - Number(state.historyMonth.slice(5));
    if (n) moveMonth(n);
  });
}

function bindSwipeArea(area) {
  let start = null; // { x, y, id, dragging }
  let suppressClick = false;
  const reset = () => {
    for (const el of monthSlideEls()) {
      el.style.transition = 'transform .2s ease';
      el.style.transform = '';
      setTimeout(() => (el.style.transition = ''), 220);
    }
  };
  area.addEventListener('pointerdown', (e) => {
    if (state.historyView !== 'day' || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target.closest('#month-card button')) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId, dragging: false };
  });
  area.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!start.dragging) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.5) start.dragging = true;
      else if (Math.abs(dy) > 12) {
        start = null; // 縦のスクロール
        return;
      } else return;
    }
    for (const el of monthSlideEls()) el.style.transform = `translateX(${Math.max(-120, Math.min(120, dx * 0.5))}px)`;
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const swiped = start.dragging && Math.abs(dx) > 50;
    const dragged = start.dragging;
    start = null;
    if (dragged) {
      // スワイプのあとに、指を置いた日の行が押されたことにならないように
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 80);
    }
    if (swiped) moveMonth(dx < 0 ? 1 : -1);
    else if (dragged) reset();
  };
  area.addEventListener('pointerup', end);
  area.addEventListener('pointercancel', (e) => {
    if (!start || e.pointerId !== start.id) return;
    start = null;
    reset();
  });
  area.addEventListener(
    'click',
    (e) => {
      if (!suppressClick) return;
      e.stopPropagation();
      e.preventDefault();
    },
    true,
  );
}

function renderDayDetail() {
  const title = $('#day-detail-title');
  const body = $('#day-detail-body');
  const day = state.selectedDay && summarizeByDay(state.sales.filter((s) => s.dayKey === state.selectedDay)).get(state.selectedDay);
  if (!day) {
    title.textContent = '日付を選んでください';
    body.className = 'muted';
    body.textContent = '左の一覧から日付を選ぶと、その日の会計が表示されます。';
    return;
  }
  const st = exportStatus(day);
  title.textContent = displayDay(day.dayKey);
  body.className = '';
  const warn =
    st.cls === 'changed'
      ? `<div class="warn">freee用CSVに書き出した後で、この日の会計が追加・取消されています（書き出し時 ${yen(state.exports.get(day.dayKey).total)} → 現在 ${yen(day.total)}）。freee側の金額を直して「書き出し」画面の「修正済みにする」を押すか、freeeの取込履歴からその取り込みを削除して「再出力」したCSVを取り込み直してください。</div>`
      : '';
  body.innerHTML = `
    <div class="detail-summary">
      <span>${day.count}件</span>
      <span>合計 <b>${yen(day.total)}</b></span>
      <span>10%対象 ${yen(day.byRate[10] || 0)}</span>
      ${day.byRate[8] ? `<span>8%対象 ${yen(day.byRate[8])}</span>` : ''}
      <span class="badge ${st.cls}">${st.label}</span>
    </div>
    ${(() => {
      // イベント・ネットの売上がある日は、店舗・イベント・ネットの内訳も出す（2026-12-20 v1.11.1）
      const t = channelTotals(day.sales);
      return t.event || t.net ? `<div class="channel-summary">${channelSummaryHtml(t)}</div>` : '';
    })()}
    ${warn}
    ${day.sales.map(saleCardHtml).join('')}`;
}

/** 店舗・イベント・ネットごとの合計（2026-12-20 v1.11.1） */
function channelTotals(sales) {
  const t = { store: 0, event: 0, net: 0 };
  for (const s of sales) t[saleKind(state.events, s.event) || 'store'] += s.total;
  return t;
}

/** 「店舗 ¥… イベント ¥… ネット ¥…」の表示（all: 0円の項目も出す） */
function channelSummaryHtml(t, all = false) {
  return [['store', '店舗'], ['event', 'イベント'], ['net', 'ネット']]
    .filter(([k]) => all || t[k])
    .map(([k, label]) => `<span class="ch ${k}"><i></i>${label} ${yen(t[k])}</span>`)
    .join('');
}

/** 会計1件の表示（日付別・イベント別で共通） */
function saleCardHtml(s) {
  const ev = eventName(state.events, s.event);
  const kind = saleKind(state.events, s.event) || 'store';
  // 2026-12-20 v1.11.1: 店舗の売上にも「店舗」と出し、店舗・イベント・ネットのどれかがひと目で分かるようにする。押すと付け替えられる
  // 2026-12-20 v1.11.2: 「・」や「▾」を入れず、「店舗」／「イベント 名前」／「ネット 名前」と出す（種類と名前は文字の太さで分ける）
  const channel =
    kind === 'store'
      ? '<span class="ch-kind">店舗</span>'
      : `<span class="ch-kind">${KIND_LABEL[kind]}</span> <span class="ch-name">${escapeHtml(ev)}</span>`; // 間の空白は読み上げ・コピー用（見た目のすき間は CSS）
  return `
      <div class="sale-card">
        <div class="sale-head">
          <span class="time">${escapeHtml(s.time)}${s.mode === 'entry' ? `<span class="badge entry">売上入力${s.enteredDay ? `・${escapeHtml(shortDay(s.enteredDay))}に入力` : ''}</span>` : ''}</span>
          <span class="sale-actions">
            <button type="button" class="channel-pill ${kind}" data-sale-event="${escapeHtml(s.id)}" title="店舗・イベント・ネットを変える">${channel}</button>
            <button type="button" class="btn small ghost danger" data-cancel="${escapeHtml(s.id)}">取消</button>
          </span>
        </div>
        <ul class="sale-lines">
          ${s.lines
            .map(
              (l) =>
                `<li><span>${escapeHtml(l.name)} × ${l.quantity}<small class="muted">　${taxLabel(l.taxRate)}</small>${categoryLabel(l) ? `<br><span class="cat">${escapeHtml(categoryLabel(l))}</span>` : ''}</span><span>${yen(l.unitPrice * l.quantity)}</span></li>`,
            )
            .join('')}
        </ul>
        <div class="sale-foot"><span>合計 <b>${yen(s.total)}</b></span>${s.mode === 'entry' ? '' : `<span>お預かり ${yen(s.received)}</span><span>お釣り ${yen(s.change)}</span>`}</div>
      </div>`;
}

// ───────────────────────── イベント（2026-12-15 v1.8.0 追加） ─────────────────────────
// 理由: イベントで売った分を、お店の売上と分けてイベントごとに集計するため

/** 今選んでいるイベント（一覧から消されていれば null） */
function activeEvent() {
  return (state.currentEvent && state.events.find((e) => e.id === state.currentEvent.id)) || null;
}

/** 会計に付けるイベント・ネットの項目（選んでいなければ何も付けない） */
function currentEventField() {
  const ev = activeEvent();
  return ev ? { event: { id: ev.id, name: ev.name, ...(kindOf(ev) === 'net' ? { kind: 'net' } : {}) } } : {};
}

/** "12/14" または "12/14〜12/15" */
function periodLabel(g) {
  if (!g.from) return '';
  return g.from === g.to ? shortDay(g.from) : `${shortDay(g.from)}〜${shortDay(g.to)}`;
}

/** お会計画面のカートの上の「イベント・ネット」の表示 */
function renderEventChip() {
  if (state.currentEvent && !activeEvent()) {
    // ほかの端末などで削除された
    state.currentEvent = null;
    saveCurrentEvent(null);
  }
  const ev = activeEvent();
  const kind = ev ? kindOf(ev) : '';
  const since = ev && state.currentEvent.since && state.currentEvent.since < dayKey() ? state.currentEvent.since : '';
  const btn = $('#btn-event');
  btn.classList.toggle('on', !!ev);
  btn.classList.toggle('net', kind === 'net'); // ネットは色を変えて、イベントと見分けやすくする（2026-12-20 v1.11.0）
  // 前の日に選んだまま：終わったイベントを選んだままにしていないか気づけるように、選んだ日も出す
  btn.classList.toggle('stale', !!since);
  // 2026-12-20 v1.11.1: 何も選んでいないときは「店舗」（ふだんのお店の売上）と出す
  $('#event-chip-label').textContent = ev ? KIND_LABEL[kind] : '売上';
  $('#event-chip-name').textContent = ev ? `${ev.name}${since ? `（${shortDay(since)}から）` : ''}` : '店舗';
}

function openEventPicker(mode, saleId = null) {
  state.eventPicker = { mode, saleId };
  $('#event-new-name').value = '';
  $('#net-new-name').value = '';
  renderEventPicker();
  $('#modal-event').hidden = false;
}

function closeEventPicker() {
  $('#modal-event').hidden = true;
}

function renderEventPicker() {
  const { mode, saleId } = state.eventPicker;
  const sale = mode === 'sale' ? state.sales.find((s) => s.id === saleId) : null;
  if (mode === 'sale' && !sale) {
    closeEventPicker();
    return;
  }
  const selectedId = mode === 'sale' ? sale.event?.id || '' : activeEvent()?.id || '';
  $('#event-sheet-title').textContent = mode === 'sale' ? 'この会計は店舗・イベント・ネットのどれ？' : '店舗・イベント・ネットを選ぶ';
  $('#event-sheet-note').textContent =
    mode === 'sale'
      ? `${displayDay(sale.dayKey)} ${sale.time} の会計（${yen(sale.total)}）を、店舗・イベント・ネットのどの売上にするか選びます。`
      : 'イベントやネットを選ぶと、選んでいる間の会計がその売上になります。イベントが終わったときや、ネットの分を入れ終わったときは、「店舗」に戻してください。';
  const sums = summarizeByEvent(state.sales, state.events);
  const chosen = '<span class="badge done">選択中</span>';
  $('#event-none').innerHTML = `<li class="${selectedId ? '' : 'selected'}">
      <button type="button" class="event-pick" data-pick=""><span class="name">店舗</span><span class="sub">イベントでもネットでもない、ふだんのお店の売上</span>${selectedId ? '' : chosen}</button>
    </li>`;
  const rowsOf = (kind) => {
    const list = sortEvents(state.events.filter((e) => kindOf(e) === kind));
    if (!list.length) return `<li class="event-empty muted">${kind === 'net' ? 'まだネットの種類がありません。上の欄に名前を入れて「追加」を押してください。' : 'まだイベントがありません。'}</li>`;
    return list
      .map((ev) => {
        const g = sums.get(ev.id);
        const sub = g.count ? `${g.count}件 ${yen(g.total)}・${periodLabel(g)}` : 'まだ売上なし';
        const id = escapeHtml(ev.id);
        return `<li class="${ev.id === selectedId ? 'selected' : ''}">
      <button type="button" class="event-pick" data-pick="${id}"><span class="name">${escapeHtml(ev.name)}</span><span class="sub">${escapeHtml(sub)}</span>${ev.id === selectedId ? chosen : ''}</button>
      <span class="event-row-actions">
        <button type="button" class="btn small ghost" data-rename="${id}">名前</button>
        <button type="button" class="btn small ghost danger" data-remove="${id}">削除</button>
      </span>
    </li>`;
      })
      .join('');
  };
  $('#event-list').innerHTML = rowsOf('event');
  $('#net-list').innerHTML = rowsOf('net');
}

/** 「○○」（ネットなら「ネット ○○」）のような呼び方 */
function eventCall(ev) {
  return kindOf(ev) === 'net' ? `ネット「${ev.name}」` : `「${ev.name}」`;
}

async function onPickEvent(id) {
  const ev = id ? state.events.find((e) => e.id === id) : null;
  if (id && !ev) return;
  if (state.eventPicker.mode === 'sale') {
    await setSaleEvent(state.eventPicker.saleId, ev);
    closeEventPicker();
    return;
  }
  state.currentEvent = ev ? { id: ev.id, since: dayKey() } : null;
  saveCurrentEvent(state.currentEvent);
  renderEventChip();
  closeEventPicker();
  log(`イベント・ネットの選択 ${ev ? kindOf(ev) : 'なし'}`);
  toast(ev ? `${eventCall(ev)}の売上として記録します` : '店舗の売上に戻しました');
}

/** 会計のイベント・ネットを付け直す（ev が null なら外す） */
async function setSaleEvent(saleId, ev) {
  const sale = state.sales.find((s) => s.id === saleId);
  if (!sale || (sale.event?.id || '') === (ev?.id || '')) return;
  // 付け直した時刻を持たせる（ほかの端末でも付け直したときに、新しいほうを採用するため）
  const updated = { ...sale, eventAt: Date.now() };
  if (ev) updated.event = { id: ev.id, name: ev.name, ...(kindOf(ev) === 'net' ? { kind: 'net' } : {}) };
  else delete updated.event;
  try {
    await db.putSale(updated);
    state.sales = state.sales.map((s) => (s.id === saleId ? updated : s));
    sync.enqueueSale(updated).catch((e) => logError('同期の送信待ちに追加できませんでした', e));
    log(`会計のイベント・ネットを付け直し day=${sale.dayKey} ${ev ? kindOf(ev) : 'なし'}`);
    renderHistory();
    toast(ev ? `${eventCall(ev)}の売上にしました` : '店舗の売上にしました');
  } catch (e) {
    logError('会計のイベント・ネットの付け直しに失敗', e);
    alert(`付け直せませんでした。\n${e?.message || e}`);
  }
}

function cleanEventName(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 40);
}

function commitEvents() {
  saveEvents(state.events);
  sync.enqueueConfig('events').catch((e) => logError('イベント・ネットの同期に失敗', e));
  renderEventChip();
  if (!$('#modal-event').hidden) renderEventPicker();
  if (state.tab === 'history') renderHistory();
}

/** 新しいイベント・ネットの種類を作り、そのまま選ぶ（会計の付け直しのときは、その会計に付ける） */
function onAddEvent(kind = 'event') {
  const input = kind === 'net' ? $('#net-new-name') : $('#event-new-name');
  const name = cleanEventName(input.value);
  if (!name) {
    toast(kind === 'net' ? 'ネットの種類（お店の名前など）を入れてください' : 'イベント名を入れてください');
    input.focus();
    return;
  }
  // 同じ種類の中で、同じ名前は作らない
  if (state.events.some((e) => kindOf(e) === kind && e.name === name)) {
    toast(kind === 'net' ? '同じ名前のネットの種類があります' : '同じ名前のイベントがあります。日付などを付けて分けてください');
    return;
  }
  const ev = { id: newId(), name, createdAt: new Date().toISOString(), ...(kind === 'net' ? { kind: 'net' } : {}) };
  state.events = [...state.events, ev];
  input.value = '';
  input.blur();
  commitEvents();
  log(`${KIND_LABEL[kind]}を追加`);
  onPickEvent(ev.id);
}

function onRenameEvent(id) {
  const ev = state.events.find((e) => e.id === id);
  if (!ev) return;
  const kind = kindOf(ev);
  const raw = prompt(kind === 'net' ? 'ネットの種類の名前' : 'イベントの名前', ev.name);
  if (raw === null) return;
  const name = cleanEventName(raw);
  if (!name || name === ev.name) return;
  if (state.events.some((e) => e.id !== id && kindOf(e) === kind && e.name === name)) {
    toast('同じ名前があります');
    return;
  }
  state.events = state.events.map((e) => (e.id === id ? { ...e, name } : e));
  commitEvents();
  toast('名前を変えました');
}

function onRemoveEvent(id) {
  const ev = state.events.find((e) => e.id === id);
  if (!ev) return;
  const kind = kindOf(ev);
  const g = summarizeByEvent(state.sales, state.events).get(id);
  const what = kind === 'net' ? `ネット「${ev.name}」` : `イベント「${ev.name}」`;
  const msg = g.count
    ? `${what}を一覧から削除しますか？\n\nこの会計（${g.count}件 ${yen(g.total)}）は消えません。売上履歴の「${KIND_LABEL[kind]}別」にもそのまま残ります。`
    : `${what}を削除しますか？`;
  if (!confirm(msg)) return;
  state.events = state.events.filter((e) => e.id !== id);
  if (state.currentEvent?.id === id) {
    state.currentEvent = null;
    saveCurrentEvent(null);
  }
  commitEvents();
  log(`${KIND_LABEL[kind]}を削除`);
  toast('削除しました');
}

/** 売上履歴のイベント別・ネット別の一覧（kind: 'event' / 'net'） */
function renderEventHistory(kind = 'event') {
  $('#history-list-title').textContent = `${KIND_LABEL[kind]}別の売上`;
  const groups = [...summarizeByEvent(state.sales, state.events).values()].filter((g) => g.kind === kind);
  // 最後に売れた日が新しい順。まだ売上のないもの（これからのイベントなど）は上に
  groups.sort((a, b) => (b.to || '9999').localeCompare(a.to || '9999'));
  $('#day-list').innerHTML = groups.length
    ? groups
        .map(
          (g) => `<li><button type="button" class="day-item ${g.id === state.selectedEvent ? 'selected' : ''}" data-event="${escapeHtml(g.id)}">
            <span class="date">${escapeHtml(g.name)}</span>
            <span class="amount">${yen(g.total)}</span>
            <span class="sub">${g.count ? `${g.count}件・${escapeHtml(periodLabel(g))}` : 'まだ売上なし'}</span>
            ${g.removed ? '<span class="badge pending">一覧から削除済み</span>' : ''}
          </button></li>`,
        )
        .join('')
    : `<li class="empty muted">まだ${KIND_LABEL[kind]}がありません。お会計画面のカートの上にある「店舗」のボタンから作れます。</li>`;
  renderEventDetail(kind);
}

function renderEventDetail(kind = 'event') {
  const title = $('#day-detail-title');
  const body = $('#day-detail-body');
  const found = state.selectedEvent && summarizeByEvent(state.sales, state.events).get(state.selectedEvent);
  const g = found && found.kind === kind ? found : null; // 別の種類を選んでいたら出さない
  if (!g) {
    title.textContent = kind === 'net' ? 'ネットの種類を選んでください' : 'イベントを選んでください';
    body.className = 'muted';
    body.textContent = `左の一覧から選ぶと、その${KIND_LABEL[kind]}の売上の合計と会計が表示されます。`;
    return;
  }
  title.textContent = kind === 'net' ? `ネット ${g.name}` : g.name; // 2026-12-20 v1.11.2: 「・」を入れない
  body.className = '';
  if (!g.count) {
    body.innerHTML = `<p class="muted">この${KIND_LABEL[kind]}の会計はまだありません。お会計画面でこれを選んでから会計（売上入力）すると、ここに入ります。</p>`;
    return;
  }
  const period = g.from === g.to ? displayDay(g.from) : `${displayDay(g.from)}〜${displayDay(g.to)}`;
  const days = [...summarizeByDay(g.sales).values()].sort((a, b) => a.dayKey.localeCompare(b.dayKey));
  body.innerHTML = `
    <div class="detail-summary">
      <span>${escapeHtml(period)}</span>
      <span>${g.count}件</span>
      <span>合計 <b>${yen(g.total)}</b></span>
      <span>10%対象 ${yen(g.byRate[10] || 0)}</span>
      ${g.byRate[8] ? `<span>8%対象 ${yen(g.byRate[8])}</span>` : ''}
    </div>
    ${days
      .map(
        (d) => `<h3 class="sub-day">${displayDay(d.dayKey)}<span>${d.count}件 ${yen(d.total)}</span></h3>
      ${d.sales.map(saleCardHtml).join('')}`,
      )
      .join('')}`;
}

async function cancelSale(id) {
  const sale = state.sales.find((s) => s.id === id);
  if (!sale) return;
  const exported = state.exports.has(sale.dayKey);
  const msg =
    `${displayDay(sale.dayKey)} ${sale.time} の会計（${yen(sale.total)}）を取り消しますか？` +
    (exported ? '\n\nこの日はfreee用CSVに書き出し済みです。取り消すとfreee側の修正も必要になります。' : '');
  if (!confirm(msg)) return;
  try {
    await db.deleteSale(id);
    state.sales = state.sales.filter((s) => s.id !== id);
    log(`会計取消 day=${sale.dayKey} total=${sale.total}`);
    // ほかの端末でも取り消されるように記録する（2026-12-13 v1.4.0）
    sync.recordSaleDeletion(sale).catch((e) => logError('取消の同期記録に失敗', e));
    renderHistory();
    updateTodaySummary();
    toast('会計を取り消しました');
  } catch (e) {
    logError('会計の取消に失敗', e);
    alert(`取り消せませんでした。\n${e?.message || e}`);
  }
}

// ───────────────────────── 書き出し ─────────────────────────

function renderExport() {
  const summaries = summarizeByDay(state.sales);
  const todayKey = dayKey();
  const pending = [...summaries.values()].filter((d) => !state.exports.has(d.dayKey)).sort((a, b) => a.dayKey.localeCompare(b.dayKey));

  // 営業中の「今日」は、閉店後に書き出すほうが安全なので最初はチェックを外しておく
  // 2026-12-20 v1.12.0: テストの売上が入った日も、freee に取り込まないよう最初はチェックを外し「テストあり」と出す
  const hasTest = (d) => d.sales.some(isTestSale);
  $('#pending-days').innerHTML = pending.length
    ? pending
        .map(
          (d) => `<li><label>
            <input type="checkbox" value="${d.dayKey}" ${d.dayKey === todayKey || hasTest(d) ? '' : 'checked'}>
            <span>${displayDay(d.dayKey)}${d.dayKey === todayKey ? '（今日・営業中）' : ''}　${d.count}件${hasTest(d) ? ' <span class="badge test">テストあり</span>' : ''}</span>
            <span class="amt">${yen(d.total)}</span>
          </label></li>`,
        )
        .join('')
    : '<li class="empty">未書き出しの日はありません</li>';
  const testDays = pending.filter(hasTest).length;
  $('#pending-test-warn').hidden = !testDays;
  $('#pending-test-warn').textContent = testDays
    ? `テストの売上（【テスト】）が入っている日が ${testDays}日 あります。チェックを外してあります。freee には取り込まないでください。`
    : '';
  $('#btn-build-csv').disabled = pending.length === 0;

  const exported = [...state.exports.values()].sort((a, b) => b.dayKey.localeCompare(a.dayKey));
  $('#exported-days').innerHTML = exported.length
    ? exported
        .map((r) => {
          const now = summaries.get(r.dayKey);
          const currentTotal = now ? now.total : 0;
          const changed = currentTotal !== r.total;
          return `<li>
            <span class="grow"><b>${displayDay(r.dayKey)}</b>　${yen(r.total)}
              ${changed ? `<span class="badge changed">変更あり（現在 ${yen(currentTotal)}）</span>` : ''}
              <br><span class="muted small">${escapeHtml(r.exportedAt || '')} に書き出し</span></span>
            ${changed ? `<button type="button" class="btn small" data-resolve="${r.dayKey}">修正済みにする</button>` : ''}
            ${currentTotal > 0 ? `<button type="button" class="btn small" data-reexport="${r.dayKey}">再出力</button>` : ''}
            <button type="button" class="btn small ghost" data-unexport="${r.dayKey}">未書き出しに戻す</button>
          </li>`;
        })
        .join('')
    : '<li class="empty">まだありません</li>';

  if (!$('#detail-month').value) $('#detail-month').value = dayKey().slice(0, 7);
  renderStorageStatus();
  renderExpenseExport(); // 経費の freee 用 CSV（2026-12-13 v1.6.0）
}

/** 指定した日の freee 用 CSV を作り、確認用の表を表示する */
function prepareCsv(dayKeys) {
  const summaries = summarizeByDay(state.sales);
  const days = dayKeys.map((k) => summaries.get(k)).filter(Boolean);
  const warnBox = $('#csv-warning');
  warnBox.hidden = true;
  if (!days.length) {
    toast('書き出す売上がありません');
    return;
  }
  const needs8 = days.some((d) => (d.byRate[8] || 0) > 0);
  const missing = missingSettings(state.settings, needs8);
  if (missing.length) {
    warnBox.textContent = `設定画面で次の項目を入力してください：${missing.join('、')}`;
    warnBox.hidden = false;
    return;
  }
  const rows = buildFreeeRows(days, state.settings);
  const header = rows[0];
  const col = (name) => header.indexOf(name);
  const show = ['発生日', '管理番号', '勘定科目', '税区分', '金額', '決済口座'];
  const total = days.reduce((s, d) => s + d.total, 0);
  $('#csv-preview').innerHTML = `<table>
      <thead><tr>${show.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows
        .slice(1)
        .map((r) => `<tr>${show.map((h) => `<td class="${h === '金額' ? 'num' : ''}">${h === '金額' ? yen(r[col(h)]) : escapeHtml(r[col(h)])}</td>`).join('')}</tr>`)
        .join('')}</tbody>
      <tfoot><tr><td colspan="4">${days.length}日分・${rows.length - 1}行</td><td class="num"><b>${yen(total)}</b></td><td></td></tr></tfoot>
    </table>`;
  state.pendingCsv = {
    csv: toCsv(rows),
    filename: freeeFileName(days.map((d) => d.dayKey)),
    days: days.map((d) => ({ dayKey: d.dayKey, total: d.total, byRate: { ...d.byRate } })),
  };
  $('#csv-result').hidden = false;
  $('#csv-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function shareCsv() {
  const p = state.pendingCsv;
  if (!p) return;
  const ok = await saveFile(p.filename, p.csv, 'text/csv');
  if (!ok) {
    toast('キャンセルしました（書き出し済みにはしていません）');
    return;
  }
  const exportedAt = `${jstTimestamp()} JST`;
  const records = p.days.map((d) => ({ ...d, exportedAt, fileName: p.filename }));
  try {
    await db.putExports(records);
    for (const r of records) state.exports.set(r.dayKey, r);
    log(`freee用CSV書き出し ${p.filename} days=${records.length}`);
    // ほかの端末でも「書き出し済み」になるようにする（二重取り込み防止。2026-12-13 v1.4.0）
    sync.enqueueMarks(records).catch((e) => logError('書き出しの印の同期に失敗', e));
  } catch (e) {
    logError('書き出し記録の保存に失敗', e);
  }
  state.pendingCsv = null;
  $('#csv-result').hidden = true;
  renderExport();
  toast('保存しました。freee会計で取り込んでください');
}

async function renderStorageStatus() {
  const parts = [];
  try {
    if (navigator.storage?.persisted) {
      parts.push((await navigator.storage.persisted()) ? 'データ保護：有効' : 'データ保護：未許可（バックアップをこまめに）');
    }
    if (navigator.storage?.estimate) {
      const { usage = 0 } = await navigator.storage.estimate();
      parts.push(`使用量 約${Math.max(1, Math.round(usage / 1024))}KB`);
    }
  } catch {
    /* 取得できない環境では表示しないだけ */
  }
  const last = localStorage.getItem('regi.lastBackup');
  parts.push(last ? `最終バックアップ ${last}` : 'バックアップ未実施');
  $('#storage-status').textContent = parts.join('　／　');
}

async function onRestore(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = parseBackup(await file.text());
    const ok = confirm(
      `バックアップの会計 ${data.sales.length}件・経費 ${data.expenses.length}件を読み込みます。\n今ある会計・経費は消えず、同じものは上書きされます（レシート写真はバックアップに入っていません）。\n設定・カテゴリー・よく使う商品・イベントの一覧は、バックアップの内容に置き換わります。\nよろしいですか？`,
    );
    if (!ok) return;
    await db.restore(data);
    if (data.settings) {
      state.settings = { ...DEFAULT_SETTINGS, ...data.settings };
      saveSettings(state.settings);
    }
    if (data.presets) {
      state.presets = data.presets;
      savePresets(state.presets);
    }
    if (data.categories) {
      state.categories = data.categories;
      saveCategories(state.categories);
    }
    const events = normalizeEvents(data.events); // 2026-12-15 v1.8.0（それより前のバックアップには入っていない）
    if (events) {
      state.events = events;
      saveEvents(state.events);
    }
    await loadData();
    await loadExpenses();
    log(`バックアップから復元 sales=${data.sales.length} expenses=${data.expenses.length}`);
    sync.enqueueRestored(data.sales, data.exports || [], data.expenses).catch((e) => logError('復元データの同期に失敗', e));
    renderAll();
    toast('復元しました');
  } catch (err) {
    logError('復元に失敗', err);
    alert(`復元できませんでした。\n${err?.message || err}`);
  }
}

// ───────────────────────── 設定 ─────────────────────────

const SETTING_FIELDS = [
  ['#set-account', 'accountItem'],
  ['#set-tax10', 'taxName10'],
  ['#set-tax8', 'taxName8'],
  ['#set-wallet', 'wallet'],
  ['#set-partner', 'partner'],
  ['#set-item', 'item'],
  // 経費の書き出し（2026-12-13 v1.6.0）
  ['#set-exp-acc-purchase', 'expAccountPurchase'],
  ['#set-exp-acc-travel', 'expAccountTravel'],
  ['#set-exp-acc-tool', 'expAccountTool'],
  ['#set-exp-acc-other', 'expAccountOther'],
  ['#set-exp-tax10', 'expTax10'],
  ['#set-exp-tax8', 'expTax8'],
  ['#set-exp-wallet-cash', 'expWalletCash'],
  ['#set-exp-wallet-paypay', 'expWalletPaypay'],
  ['#set-exp-wallet-merpay', 'expWalletMerpay'],
];

function renderSettings() {
  for (const r of $$('input[name=mode]')) r.checked = r.value === state.mode;
  for (const [sel, key] of SETTING_FIELDS) $(sel).value = state.settings[key] ?? '';
  $('#set-segments').checked = !!state.settings.includeSegments;
  $('#preset-list').innerHTML = state.presets.length
    ? state.presets
        .map(
          (p, i) => `<li>
            <span class="grow"><b>${escapeHtml(p.name)}</b>　${yen(p.price)}　<span class="muted">${taxLabel(p.taxRate)}${(() => {
              const label = categoryLabel(resolveCategory(state.categories, p.majorId, p.minorId));
              return label ? `　${escapeHtml(label)}` : '';
            })()}</span></span>
            <button type="button" class="btn small" data-preset-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="上へ">↑</button>
            <button type="button" class="btn small ghost danger" data-preset-del="${i}">削除</button>
          </li>`,
        )
        .join('')
    : '<li class="empty">まだ登録されていません</li>';
  fillCategorySelects($('#preset-major'), $('#preset-minor'), $('#preset-major').value, $('#preset-minor').value);
  renderCategoryTree();
  renderTestDataPanel(); // 100件のテストデータ（2026-12-20 v1.12.0）
  $('#app-version').textContent = `バージョン ${APP_VERSION}`;
}

function onSaveSettings() {
  const next = { ...state.settings };
  for (const [sel, key] of SETTING_FIELDS) next[key] = $(sel).value.trim();
  next.includeSegments = $('#set-segments').checked;
  state.settings = next;
  saveSettings(next);
  sync.enqueueConfig('settings').catch((e) => logError('設定の同期に失敗', e));
  log('設定を保存');
  toast('設定を保存しました');
}

function onAddPreset() {
  const name = $('#preset-name').value.trim();
  const priceText = $('#preset-price').value.replace(/[^\d０-９]/g, '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const price = Number(priceText);
  if (!name || !(price > 0) || priceText.length > MAX_DIGITS) {
    toast('品名と金額を入力してください');
    return;
  }
  const cat = resolveCategory(state.categories, $('#preset-major').value, $('#preset-minor').value);
  state.presets.push({ id: newId(), name, price, taxRate: Number($('#preset-tax').value), majorId: cat.majorId, minorId: cat.minorId });
  savePresets(state.presets);
  sync.enqueueConfig('presets').catch((e) => logError('よく使う商品の同期に失敗', e));
  $('#preset-name').value = '';
  $('#preset-price').value = '';
  renderSettings();
  renderPresets();
}

// ───────────────────────── カテゴリーの管理（2026-12-13 追加） ─────────────────────────

function renderCategoryTree() {
  const tree = $('#category-tree');
  if (!state.categories.length) {
    tree.innerHTML = '<p class="muted small">まだカテゴリーがありません。下の欄から大カテゴリーを追加してください。</p>';
    return;
  }
  tree.innerHTML = state.categories
    .map(
      (m, i) => `
      <div class="cat-major" data-major="${escapeHtml(m.id)}">
        <div class="cat-major-head">
          <span class="swatch" style="background: ${majorColorVar(m.id) || 'var(--series-other)'}" title="グラフでの色"></span>
          <b>${escapeHtml(m.name)}</b>
          <button type="button" class="btn small" data-cat="rename">名前変更</button>
          <button type="button" class="btn small" data-cat="up" ${i === 0 ? 'disabled' : ''} aria-label="上へ">↑</button>
          <button type="button" class="btn small ghost danger" data-cat="delete">削除</button>
        </div>
        <ul class="cat-minors">
          ${
            m.children.length
              ? m.children
                  .map(
                    (c, j) => `<li data-minor="${escapeHtml(c.id)}">
                <span class="grow">${escapeHtml(c.name)}</span>
                <button type="button" class="btn small" data-cat="rename-minor">名前変更</button>
                <button type="button" class="btn small" data-cat="up-minor" ${j === 0 ? 'disabled' : ''} aria-label="上へ">↑</button>
                <button type="button" class="btn small ghost danger" data-cat="delete-minor">削除</button>
              </li>`,
                  )
                  .join('')
              : '<li class="empty">中カテゴリーはまだありません</li>'
          }
        </ul>
        <div class="cat-add-minor">
          <input type="text" placeholder="中カテゴリー名（例：コーヒー）" aria-label="${escapeHtml(m.name)}の中カテゴリー名">
          <button type="button" class="btn small" data-cat="add-minor">中カテゴリーを追加</button>
        </div>
      </div>`,
    )
    .join('');
}

/** 名前の確認（空欄・同じ名前の重複を防ぐ）。使えない名前なら null */
function cleanCategoryName(raw, siblings, current = null) {
  const name = String(raw ?? '').trim().slice(0, 30);
  if (!name) return null;
  if (siblings.some((x) => x !== current && x.name === name)) {
    toast(`「${name}」はすでにあります`);
    return null;
  }
  return name;
}

function commitCategories(message) {
  saveCategories(state.categories);
  savePresets(state.presets);
  // カテゴリーを消すと、よく使う商品のカテゴリーも外れるので、両方送る（2026-12-13 v1.4.0）
  sync.enqueueConfig('categories', 'presets').catch((e) => logError('カテゴリーの同期に失敗', e));
  renderSettings();
  renderPresets();
  renderRegisterCategories();
  log(`カテゴリー変更 ${message}`);
}

function onAddMajor() {
  const input = $('#new-major');
  const name = cleanCategoryName(input.value, state.categories);
  if (!name) return;
  state.categories.push(makeMajor(name));
  input.value = '';
  commitCategories(`大カテゴリー追加 ${name}`);
}

function onCategoryAction(e) {
  const btn = e.target.closest('[data-cat]');
  if (!btn) return;
  const majorEl = btn.closest('[data-major]');
  const major = state.categories.find((m) => m.id === majorEl?.dataset.major);
  if (!major) return;
  const minorEl = btn.closest('[data-minor]');
  const minor = minorEl ? major.children.find((c) => c.id === minorEl.dataset.minor) : null;
  const act = btn.dataset.cat;

  if (act === 'rename' || act === 'rename-minor') {
    const target = act === 'rename' ? major : minor;
    const siblings = act === 'rename' ? state.categories : major.children;
    const raw = prompt('新しい名前を入力してください', target.name);
    if (raw === null) return;
    const name = cleanCategoryName(raw, siblings, target);
    if (!name) return;
    target.name = name;
  } else if (act === 'up') {
    // 並び順はグラフの色の順番にもなる
    const i = state.categories.indexOf(major);
    if (i > 0) [state.categories[i - 1], state.categories[i]] = [state.categories[i], state.categories[i - 1]];
  } else if (act === 'up-minor') {
    const j = major.children.indexOf(minor);
    if (j > 0) [major.children[j - 1], major.children[j]] = [major.children[j], major.children[j - 1]];
  } else if (act === 'delete') {
    const ok = confirm(
      `「${major.name}」を削除しますか？\n中カテゴリーも一緒に削除されます。\nこのカテゴリーを使っている「よく使う商品」は未分類になります。\nこれまでの売上の記録は、そのままの名前で残ります。`,
    );
    if (!ok) return;
    state.categories = state.categories.filter((m) => m !== major);
    for (const p of state.presets) {
      if (p.majorId === major.id) {
        p.majorId = '';
        p.minorId = '';
      }
    }
  } else if (act === 'delete-minor') {
    if (!confirm(`「${major.name} › ${minor.name}」を削除しますか？\nこれまでの売上の記録は、そのままの名前で残ります。`)) return;
    major.children = major.children.filter((c) => c !== minor);
    for (const p of state.presets) if (p.minorId === minor.id) p.minorId = '';
  } else if (act === 'add-minor') {
    const input = majorEl.querySelector('.cat-add-minor input');
    const name = cleanCategoryName(input.value, major.children);
    if (!name) return;
    major.children.push(makeMinor(name));
  }
  commitCategories(`${act} ${major.name}`);
}

// ───────────────────────── グラフ（2026-12-13 追加） ─────────────────────────

function fullDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return `${y}年${m}月${d}日`;
}

/**
 * 期間を指定して、大カテゴリー別の円グラフと、選んだ大カテゴリーの中カテゴリー別・商品別の内訳を表示する
 * 最初は「今月1日〜今日」を表示する
 */
function renderGraph() {
  const g = state.graph;
  if (!g.from || !g.to) {
    const today = dayKey();
    g.from = `${today.slice(0, 8)}01`;
    g.to = today;
  }
  if (g.from > g.to) [g.from, g.to] = [g.to, g.from];
  $('#graph-from').value = g.from;
  $('#graph-to').value = g.to;

  const agg = aggregateByCategory(state.sales, g.from, g.to, state.categories);
  const range = g.from === g.to ? fullDate(g.from) : `${fullDate(g.from)} 〜 ${fullDate(g.to)}`;
  $('#graph-summary').innerHTML = agg.total
    ? `${range}　売上合計 <b>${yen(agg.total)}</b>　会計 ${agg.saleCount}件　<span class="muted small">（金額は税込）</span>`
    : `${range} の売上はありません`;

  const { slices, colorOf } = buildSlices(agg.majors, '');
  const byValue = [...agg.majors].sort((a, b) => b.value - a.value);
  if (!agg.majors.some((m) => m.key === g.selectedMajor)) {
    g.selectedMajor = byValue.length ? byValue[0].key : null;
    g.selectedMinor = null;
  }
  // 「その他」にまとめたカテゴリーを選んでいるときは、グラフでは「その他」を強調する
  const selSlice = colorOf.get(g.selectedMajor) === '--series-other' ? '__other__' : g.selectedMajor;
  $('#chart-major').innerHTML = donutSvg(slices, { selectedKey: selSlice, ariaLabel: '大カテゴリー別の売上' });
  $('#table-major').innerHTML = shareTable(
    byValue.map((m) => ({ key: m.key, label: m.label, value: m.value, colorVar: colorOf.get(m.key) })),
    agg.total,
    { selectedKey: g.selectedMajor, caption: '大カテゴリー' },
  );
  renderGraphDetail(agg);
}

function renderGraphDetail(agg) {
  const g = state.graph;
  const major = agg.majors.find((m) => m.key === g.selectedMajor);
  if (!major) {
    $('#minor-title').textContent = '中カテゴリー別の売上';
    $('#chart-minor').innerHTML = '<div class="chart-empty">左のグラフでカテゴリーを選んでください</div>';
    $('#table-minor').innerHTML = '';
    $('#items-title').hidden = true;
    $('#table-items').innerHTML = '';
    return;
  }
  $('#minor-title').textContent = `「${major.label}」の中カテゴリー別`;
  if (major.minors.some((n) => n.key !== '')) {
    const { slices, colorOf } = buildSlices(major.minors, '');
    const selSlice = colorOf.get(g.selectedMinor) === '--series-other' ? '__other__' : g.selectedMinor;
    $('#chart-minor').innerHTML = donutSvg(slices, { selectedKey: selSlice, centerTitle: major.label, ariaLabel: `${major.label}の中カテゴリー別の売上` });
    $('#table-minor').innerHTML = shareTable(
      [...major.minors].sort((a, b) => b.value - a.value).map((n) => ({ key: n.key, label: n.label, value: n.value, colorVar: colorOf.get(n.key) })),
      major.value,
      { selectedKey: g.selectedMinor, caption: '中カテゴリー' },
    );
  } else {
    $('#chart-minor').innerHTML = `<div class="chart-empty">${major.key ? 'このカテゴリーには、中カテゴリーの付いた売上がありません' : 'カテゴリーが付いていない商品の売上です'}</div>`;
    $('#table-minor').innerHTML = '';
  }
  $('#items-title').hidden = false;
  $('#items-title').textContent = `「${major.label}」の商品別`;
  $('#table-items').innerHTML = shareTable(
    major.items.slice(0, 30).map((i) => ({ key: i.label, label: `${i.label}（${i.quantity}個）`, value: i.value, colorVar: null })),
    major.value,
    { selectable: false, caption: '商品' },
  );
}

function onGraphSelect(e, level) {
  const el = e.target.closest('[data-key]');
  if (!el) return;
  const key = el.dataset.key;
  if (key === '__other__') {
    toast('「その他」は小さいカテゴリーをまとめたものです。下の表から選んでください');
    return;
  }
  const g = state.graph;
  if (level === 'major') {
    g.selectedMajor = key;
    g.selectedMinor = null;
  } else {
    // 同じものをもう一度押すと選択を外して合計表示に戻す
    g.selectedMinor = g.selectedMinor === key ? null : key;
  }
  renderGraph();
  // 画面が狭く内訳が下に来るとき（iPhone など）は、内訳までスクロールする（2026-12-13 v1.3.0）
  if (level === 'major' && matchMedia('(max-width: 899px)').matches) {
    $('#minor-title').closest('.panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ───────────────────────── 取扱説明書 ─────────────────────────

/**
 * 取扱説明書を開く（section: 'quick' = かんたんレジ打ち、'top' = 目次）
 * 理由: 会計の途中でも見られるよう、レジ画面の上に重ねて表示し、閉じればカートはそのまま残る
 * 変更日: 2026-12-13
 */
function openManual(section = 'top') {
  const frame = $('#manual-frame');
  $('#in-name').blur();
  // 先に表示してから移動する（非表示のままだとスクロールが効かないため）
  $('#modal-manual').hidden = false;
  if (!frame.dataset.loaded) {
    frame.src = `manual.html#${section}`;
    frame.dataset.loaded = '1';
  } else {
    requestAnimationFrame(() => {
      try {
        // 2回目以降は読み込み直さず、目的の見出しへ移動する（同じ見出しでも必ず先頭へ）
        const target = frame.contentDocument.getElementById(section);
        if (target) target.scrollIntoView({ behavior: 'instant', block: 'start' });
        else frame.contentWindow.location.hash = section;
      } catch {
        frame.src = `manual.html#${section}`;
      }
    });
  }
  log(`取扱説明書を表示 section=${section}`);
}

// ───────────────────────── iCloud 同期（2026-12-13 v1.4.0 追加） ─────────────────────────
// 理由: 同じ Apple ID でサインインした iPhone と iPad の売上・設定を自動でそろえるため。
//       同期の中身は sync.js。ここでは状態の表示と、ほかの端末のデータが届いたときの画面の描き直しを行う

/** 上部の「同期済み」などの表示と、設定画面の「iCloud同期」欄を描く */
function renderSync(s = sync.getStatus()) {
  const pill = $('#sync-status');
  pill.hidden = !s.enabled;
  if (s.enabled) {
    let long = '同期済み';
    let short = '同期済';
    let cls = 'ok';
    if (s.phase === 'auth') [long, short, cls] = ['iCloud 要サインイン', '要サインイン', 'warn'];
    else if (s.phase === 'error') [long, short, cls] = ['同期エラー', '同期エラー', 'error'];
    else if (s.phase === 'syncing') [long, short, cls] = ['同期中…', '同期中', ''];
    else if (s.pending > 0) [long, short, cls] = [`未送信 ${s.pending}件`, `未送信${s.pending}`, 'warn'];
    else if (!s.online || s.phase === 'offline') cls = '';
    pill.querySelector('.sync-long').textContent = long;
    pill.querySelector('.sync-short').textContent = short;
    pill.className = `pill sync-pill ${cls}`;
    pill.title = s.lastSyncAt ? `最終同期 ${s.lastSyncAt}` : 'まだ同期していません';
  }

  const id = s.user ? `ID ${s.user.slice(0, 8)}…` : 'ID 確認中';
  const where = s.environment === 'production' ? '' : '（開発用の保存先）';
  let stateText = 'オフ（この端末の中だけに保存しています）';
  if (s.enabled && (s.phase === 'auth' || !s.signedIn)) stateText = 'サインインが切れています（売上はこの端末に保存されています）';
  else if (s.enabled) stateText = `オン　${id}${where}${s.phase === 'syncing' ? '　同期中…' : ''}`;
  $('#sync-state').textContent = stateText;
  $('#sync-last').textContent = s.enabled ? s.lastSyncAt || 'まだありません' : '―';
  $('#sync-pending').textContent = s.enabled ? `${s.pending}件${s.pending && !s.online ? '（ネットにつながったら送ります）' : ''}` : '―';
  const err = $('#sync-error');
  err.hidden = !(s.enabled && s.phase === 'error' && s.error);
  err.textContent = s.error ? `同期できませんでした：${s.error}` : '';
  $('#btn-sync-start').hidden = s.enabled;
  $('#btn-sync-signin').hidden = !(s.enabled && (s.phase === 'auth' || !s.signedIn));
  $('#btn-sync-now').hidden = !s.enabled || s.phase === 'auth' || !s.signedIn;
  $('#btn-sync-now').disabled = s.phase === 'syncing';
  $('#btn-sync-stop').hidden = !s.enabled;
}

/** ほかの端末の売上・設定が届いたら、今の画面を描き直す（入力中の欄は消さない） */
async function onSyncData(changes) {
  if (changes.expenses) await onExpensesSynced();
  if (changes.sales || changes.exports) await loadData();
  if (changes.config.has('settings')) state.settings = loadSettings();
  if (changes.config.has('presets')) state.presets = loadPresets();
  if (changes.config.has('categories')) state.categories = loadCategories();
  if (changes.config.has('events')) {
    state.events = loadEvents();
    renderEventChip();
    if (!$('#modal-event').hidden) renderEventPicker();
  }
  if (changes.config.size) {
    renderRegisterCategories();
    renderPresets();
  }
  updateTodaySummary();
  const tab = state.tab;
  if (tab === 'history' && (changes.sales || changes.exports || changes.config.has('events'))) renderHistory();
  if (tab === 'graph' && (changes.sales || changes.config.has('categories'))) renderGraph();
  if (tab === 'export' && (changes.sales || changes.exports)) {
    if (state.pendingCsv && changes.sales) {
      // 作成済みの CSV にはほかの端末の売上が入っていないので、作り直してもらう
      state.pendingCsv = null;
      $('#csv-result').hidden = true;
      toast('ほかの端末の売上が届きました。もう一度「CSVを作成」を押してください');
    }
    renderExport();
  }
  if (tab === 'settings' && changes.config.size) {
    const active = document.activeElement;
    const typing = active && $('#screen-settings').contains(active) && active.matches('input, select, textarea');
    if (!typing) renderSettings();
  }
  log(`同期データを画面に反映 sales=${changes.sales} exports=${changes.exports} config=${[...changes.config].join('/')}`);
}

function showSyncPanel() {
  switchTab('settings');
  requestAnimationFrame(() => $('#sync-panel').scrollIntoView({ behavior: 'instant', block: 'start' }));
}

/** サインイン画面に移るとカートが消えるので、商品が入っていたら確認する */
function okToLeaveForSignIn() {
  if (sync.getStatus().signedIn || !state.cart.length) return true;
  return confirm('カートに商品があります。サインイン画面に移るとカートは空になります。よろしいですか？');
}

function bindSyncEvents() {
  $('#sync-status').addEventListener('click', showSyncPanel);
  $('#btn-sync-start').addEventListener('click', async (e) => {
    if (!okToLeaveForSignIn()) return;
    const ok = confirm(
      'iCloud同期を始めます。\n\nこの端末の売上・書き出し済みの印・カテゴリー・よく使う商品・freee取り込みの設定を、Apple ID の iCloud に送り、ほかの端末の分と合わせます。\n\nサインインしていない場合は、Apple ID のサインイン画面に移ります。iPhone と iPad で同じ Apple ID を使ってください。',
    );
    if (!ok) return;
    e.currentTarget.disabled = true;
    try {
      const r = await sync.enable();
      if (r === 'started') toast('iCloud同期を始めました');
    } catch (err) {
      logError('同期の開始に失敗', err);
      alert(`同期を始められませんでした。\n${err?.message || err}`);
    } finally {
      $('#btn-sync-start').disabled = false;
      renderSync();
    }
  });
  $('#btn-sync-signin').addEventListener('click', async () => {
    if (!okToLeaveForSignIn()) return;
    try {
      await sync.signIn();
    } catch (err) {
      logError('サインインの開始に失敗', err);
      alert(`サインイン画面を開けませんでした。ネットにつながっているか確認してください。\n${err?.message || err}`);
    }
  });
  $('#btn-sync-now').addEventListener('click', async () => {
    await sync.syncNow('手動');
    const s = sync.getStatus();
    if (s.phase === 'ok') toast('同期しました');
    else if (s.phase === 'offline') toast('オフラインです。ネットにつながったら自動で同期します');
  });
  $('#btn-sync-stop').addEventListener('click', async () => {
    const ok = confirm(
      'この端末の iCloud 同期をやめますか？\n\nこの端末の売上も、iCloud にある売上も消えません。まだ送っていない変更は送られなくなります。\nもう一度「同期を始める」を押すと再開できます。',
    );
    if (!ok) return;
    await sync.disable();
    toast('iCloud同期をやめました');
  });
}

// ───────────────────────── 画面切り替え ─────────────────────────

function switchTab(tab) {
  state.tab = tab;
  for (const name of ['register', 'history', 'graph', 'expense', 'export', 'settings']) {
    $(`#screen-${name}`).hidden = name !== tab;
  }
  $$('#tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  if (tab === 'register') applyMode();
  if (tab === 'history') renderHistory();
  if (tab === 'graph') renderGraph();
  if (tab === 'expense') renderExpenseScreen();
  if (tab === 'export') renderExport();
  if (tab === 'settings') renderSettings();
  // 売上を見る画面を開いたときは、ほかの端末の売上を取り込む（30秒以内に同期していれば省略。2026-12-13 v1.4.0）
  if (tab === 'history' || tab === 'graph' || tab === 'expense' || tab === 'export') sync.requestSync('画面切替', { minIntervalMs: 30 * 1000 });
  $('main').scrollTop = 0;
}

function renderAll() {
  renderEventChip();
  renderRegisterCategories();
  renderPresets();
  renderCart();
  applyMode();
  updatePriceUI();
  updateTodaySummary();
  switchTab(state.tab);
}

async function loadData() {
  state.sales = await db.getAllSales();
  state.exports = new Map((await db.getAllExports()).map((r) => [r.dayKey, r]));
}

// ───────────────────────── 100件のテストデータ（2026-12-20 v1.12.0 追加） ─────────────────────────
// 理由: 吉武さんの指示で、100件の売上テストを本番のアプリの画面で見られるようにするため（消す指示があるまで残す）

const TEST_EXPECTED_KEY = 'regi.testdata.expected';

function loadTestExpected() {
  try {
    return JSON.parse(localStorage.getItem(TEST_EXPECTED_KEY) || 'null');
  } catch {
    return null;
  }
}

/** 「正しい数字」と今の数字を並べる1行 */
function expectRow(label, wantCount, wantTotal, gotCount, gotTotal) {
  const ok = (wantCount === null || wantCount === gotCount) && wantTotal === gotTotal;
  return `<tr class="${ok ? 'ok' : 'ng'}"><th>${escapeHtml(label)}</th>
    <td data-label="正しい数字">${wantCount === null ? '' : `${wantCount}件 `}${yen(wantTotal)}</td>
    <td data-label="今のアプリ">${gotCount === null ? '' : `${gotCount}件 `}${yen(gotTotal)}</td>
    <td class="mark">${ok ? '✓ 一致' : '✕ 違う'}</td></tr>`;
}

function renderTestDataPanel() {
  const tests = state.sales.filter(isTestSale);
  const total = tests.reduce((a, s) => a + s.total, 0);
  $('#test-data-status').innerHTML = tests.length
    ? `<b>入っています：</b>テストの会計 ${tests.length}件（合計 ${yen(total)}）`
    : '<b>入っていません</b>（ボタンを押すと、ネットから読み込んで入れます）';
  $('#btn-test-load').hidden = tests.length > 0;
  $('#btn-test-remove').hidden = tests.length === 0;
  const exp = loadTestExpected();
  if (!tests.length || !exp) {
    $('#test-data-expected').innerHTML =
      tests.length && !exp ? '<p class="muted small">正しい数字の一覧は、テストデータを入れた端末に出ます。</p>' : '';
    return;
  }
  // 今アプリに入っているテストの分（会計のデータから直接数える）
  const kindOf2 = (s) => (!s.event ? 'store' : s.event.kind === 'net' ? 'net' : 'event');
  const sum = (list) => list.reduce((a, s) => a + s.total, 0);
  const byKind = (list, k) => list.filter((s) => kindOf2(s) === k);
  const rows = [];
  rows.push(expectRow('全体', exp.count, exp.total, tests.length, total));
  for (const [k, label] of [['store', '店舗'], ['event', 'イベント'], ['net', 'ネット']]) {
    const got = byKind(tests, k);
    rows.push(expectRow(label, exp.byKind[k].count, exp.byKind[k].total, got.length, sum(got)));
  }
  for (const c of exp.byChannel) {
    const name = TEST_TAG + c.name;
    const got = tests.filter((s) => kindOf2(s) === c.kind && eventName(state.events, s.event) === name);
    rows.push(expectRow(`${c.kind === 'net' ? 'ネット' : 'イベント'} ${name}`, c.count, c.total, got.length, sum(got)));
  }
  const reg = tests.filter((s) => s.mode !== 'entry').length;
  const lineTotals = {};
  for (const s of tests) for (const l of s.lines) lineTotals[l.taxRate] = (lineTotals[l.taxRate] || 0) + l.unitPrice * l.quantity;
  for (const r of ['10', '8']) rows.push(expectRow(`${r}%対象`, null, exp.byRate[r] || 0, null, lineTotals[r] || 0));
  const majors = {};
  for (const s of tests) for (const l of s.lines) majors[l.majorName || '未分類'] = (majors[l.majorName || '未分類'] || 0) + l.unitPrice * l.quantity;
  for (const [m, v] of Object.entries(exp.byMajor)) {
    const name = m === '未分類' ? '未分類' : TEST_TAG + m;
    rows.push(expectRow(`カテゴリー ${name}`, null, v, null, majors[name] || 0));
  }
  // 月ごと：画面の月の売上は、テストの分とテスト以外（本番）の分の合計になる
  const monthRows = exp.byMonth
    .map((m) => {
      const real = state.sales.filter((s) => !isTestSale(s) && s.dayKey.slice(0, 7) === m.month);
      const r = { total: sum(real), store: sum(byKind(real, 'store')), event: sum(byKind(real, 'event')), net: sum(byKind(real, 'net')) };
      return `<tr><th>${monthLabel(m.month)}</th>
        <td data-label="テストの分">${yen(m.total)}<br><span class="muted small">${m.count}件・${m.days}日</span></td>
        <td data-label="テスト以外">${yen(r.total)}<br><span class="muted small">${real.length}件</span></td>
        <td data-label="画面に出る月の売上"><b>${yen(m.total + r.total)}</b><br><span class="muted small">店舗 ${yen(m.store + r.store)}・イベント ${yen(m.event + r.event)}・ネット ${yen(m.net + r.net)}</span></td></tr>`;
    })
    .join('');
  $('#test-data-expected').innerHTML = `
    <h3>正しい数字と、今アプリに入っているテストの分</h3>
    <p class="muted small">「正しい数字」は、テストで入力した内容から計算したものです。付け替えや取消をしたときは、その分だけ違ってきます。レジで入れた会計 ${reg}件・売上入力 ${tests.length - reg}件（正しくは ${exp.register}件・${exp.entry}件）。</p>
    <table class="test-table"><thead><tr><th></th><th>正しい数字</th><th>今のアプリ</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table>
    <h3>売上履歴の「月の売上」に出るはずの数字</h3>
    <p class="muted small">本番の売上もある月は、テストの分と足した金額が画面に出ます。</p>
    <table class="test-table month"><thead><tr><th></th><th>テストの分</th><th>テスト以外</th><th>画面に出る月の売上</th></tr></thead><tbody>${monthRows}</tbody></table>`;
}

async function onLoadTestData() {
  if (!navigator.onLine) {
    toast('ネットにつないでから押してください');
    return;
  }
  const syncOn = sync.isEnabled();
  const ok = confirm(
    `テストの売上100件を、本番のデータに入れます。\n\n` +
      `・商品名・イベント名などの頭に【テスト】が付きます\n` +
      `・よく使う商品・カテゴリー・イベント・ネットにも、テストの分が足されます\n` +
      (syncOn ? '・iCloud同期で、ほかの端末にも入ります\n' : '') +
      `・freee用CSVには入れないでください（書き出し画面では、テストの入った日にチェックが付かないようにしています）\n\nよろしいですか？`,
  );
  if (!ok) return;
  try {
    const res = await fetch(TEST_DATA_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`読み込めませんでした（${res.status}）`);
    const t = convertTestData(await res.json());
    for (const s of t.sales) await db.putSale(s);
    state.sales = await db.getAllSales();
    state.events = mergeById(state.events, t.events);
    saveEvents(state.events);
    state.presets = mergeById(state.presets, t.presets);
    savePresets(state.presets);
    state.categories = mergeById(state.categories, t.categories);
    saveCategories(state.categories);
    localStorage.setItem(TEST_EXPECTED_KEY, JSON.stringify(t.expected));
    sync.enqueueRestored(t.sales, [], []).catch((e) => logError('テストデータの同期に失敗', e));
    log(`テストデータを入れた sales=${t.sales.length}`);
    renderAll();
    toast(`テストの売上 ${t.sales.length}件を入れました`);
  } catch (e) {
    logError('テストデータを入れられなかった', e);
    alert(`テストデータを入れられませんでした。\n${e?.message || e}`);
  }
}

async function onRemoveTestData() {
  const tests = state.sales.filter(isTestSale);
  const ok = confirm(
    `テストの会計 ${tests.length}件と、テストのイベント・ネット・よく使う商品・カテゴリー（【テスト】の付いたもの）を消します。\n本番の売上や設定は消えません。\n\nよろしいですか？`,
  );
  if (!ok) return;
  try {
    for (const s of tests) {
      await db.deleteSale(s.id);
      sync.recordSaleDeletion(s).catch((e) => logError('テストデータの削除の同期記録に失敗', e));
    }
    state.sales = state.sales.filter((s) => !isTestSale(s));
    state.events = withoutTest(state.events);
    saveEvents(state.events);
    state.presets = withoutTest(state.presets);
    savePresets(state.presets);
    state.categories = withoutTest(state.categories);
    saveCategories(state.categories);
    sync.enqueueConfig('events', 'presets', 'categories').catch((e) => logError('テストデータの削除の同期に失敗', e));
    if (state.currentEvent && isTestId(state.currentEvent.id)) {
      state.currentEvent = null;
      saveCurrentEvent(null);
    }
    localStorage.removeItem(TEST_EXPECTED_KEY);
    log(`テストデータを消した sales=${tests.length}`);
    renderAll();
    toast('テストデータを消しました');
  } catch (e) {
    logError('テストデータを消せなかった', e);
    alert(`テストデータを消せませんでした。\n${e?.message || e}`);
  }
}

// ───────────────────────── イベント登録 ─────────────────────────

function bindEvents() {
  buildKeypad($('#keypad-price'), {
    actionId: 'btn-add',
    actionLabel: '追加',
    onKey: (key) => {
      // 品名入力中にテンキーを押したらキーボードを閉じる（テンキーが隠れないように）
      if (document.activeElement === $('#in-name')) $('#in-name').blur();
      state.priceText = applyKey(state.priceText, key);
      updatePriceUI();
    },
    onAction: onAddManual,
  });
  buildKeypad($('#keypad-received'), {
    actionId: 'btn-confirm',
    actionLabel: '確定',
    onKey: (key) => {
      state.receivedText = applyKey(state.receivedText, key);
      updateCheckoutUI();
    },
    onAction: confirmSale,
  });

  $('#in-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });
  $('.reg-input').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'qty-inc') state.quantity = Math.min(state.quantity + 1, 99);
    if (act === 'qty-dec') state.quantity = Math.max(state.quantity - 1, 1);
    const rateBtn = e.target.closest('#tax-seg button');
    if (rateBtn) state.taxRate = Number(rateBtn.dataset.rate);
    const preset = e.target.closest('[data-preset]');
    if (preset) {
      const p = state.presets.find((x) => x.id === preset.dataset.preset);
      if (p) addToCart(p.name, p.price, 1, p.taxRate, resolveCategory(state.categories, p.majorId, p.minorId));
    }
    updatePriceUI();
  });
  $('#cart-list').addEventListener('click', onCartAction);
  // カテゴリーの選択（2026-12-13 追加）
  $('#in-major').addEventListener('change', (e) => {
    state.majorId = e.target.value;
    state.minorId = '';
    renderRegisterCategories();
  });
  $('#in-minor').addEventListener('change', (e) => {
    state.minorId = e.target.value;
  });
  $('#preset-major').addEventListener('change', (e) => {
    fillCategorySelects($('#preset-major'), $('#preset-minor'), e.target.value, '');
  });
  $('#btn-add-major').addEventListener('click', onAddMajor);
  $('#new-major').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') onAddMajor();
  });
  $('#category-tree').addEventListener('click', onCategoryAction);
  $('#category-tree').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('.cat-add-minor input')) e.target.nextElementSibling.click();
  });
  // グラフ（2026-12-13 追加）
  $('#graph-from').addEventListener('change', (e) => {
    if (!e.target.value) return;
    state.graph.from = e.target.value;
    renderGraph();
  });
  $('#graph-to').addEventListener('change', (e) => {
    if (!e.target.value) return;
    state.graph.to = e.target.value;
    renderGraph();
  });
  $('#chart-major').addEventListener('click', (e) => onGraphSelect(e, 'major'));
  $('#table-major').addEventListener('click', (e) => onGraphSelect(e, 'major'));
  $('#chart-minor').addEventListener('click', (e) => onGraphSelect(e, 'minor'));
  $('#table-minor').addEventListener('click', (e) => onGraphSelect(e, 'minor'));
  $('#btn-clear-cart').addEventListener('click', () => {
    if (state.cart.length && confirm('カートの商品をすべて取り消しますか？')) {
      state.cart = [];
      renderCart();
    }
  });
  // 売上入力モードではお会計の画面を出さずに記録する（2026-12-13 v1.5.0）
  $('#btn-checkout').addEventListener('click', () => (state.mode === 'entry' ? recordEntry() : openCheckout()));
  $('#entry-date').addEventListener('change', onEntryDateChange);
  $('#btn-entry-today').addEventListener('click', () => {
    state.entryDay = '';
    applyMode();
  });
  for (const r of $$('input[name=mode]')) r.addEventListener('change', onModeChange);

  $('#btn-checkout-back').addEventListener('click', closeCheckout);
  $('#quick-buttons').addEventListener('click', onQuick);
  $('#btn-next').addEventListener('click', closeCheckout);

  $('#tabbar').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) switchTab(btn.dataset.tab);
  });

  $('#day-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-day], [data-event]');
    if (!btn) return;
    if (btn.dataset.event) state.selectedEvent = btn.dataset.event;
    else state.selectedDay = btn.dataset.day;
    renderHistory();
    // 画面が狭く明細が下に来るとき（iPhone など）は、明細までスクロールする（2026-12-13 v1.3.0）
    if (matchMedia('(max-width: 899px)').matches) $('#day-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#day-detail-body').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cancel]');
    if (btn) cancelSale(btn.dataset.cancel);
    const evBtn = e.target.closest('[data-sale-event]');
    if (evBtn) openEventPicker('sale', evBtn.dataset.saleEvent);
  });

  bindMonthSwipe(); // 月の売上（2026-12-19 v1.9.0）
  // 100件のテストデータ（2026-12-20 v1.12.0）
  $('#btn-test-load').addEventListener('click', onLoadTestData);
  $('#btn-test-remove').addEventListener('click', onRemoveTestData);

  // イベント（2026-12-15 v1.8.0）
  $('#history-view').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    state.historyView = ['event', 'net'].includes(b.dataset.view) ? b.dataset.view : 'day';
    renderHistory();
  });
  $('#btn-event').addEventListener('click', () => openEventPicker('register'));
  $('#btn-event-close').addEventListener('click', closeEventPicker);
  $('#btn-event-add').addEventListener('click', () => onAddEvent('event'));
  $('#event-new-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) onAddEvent('event');
  });
  // ネット（2026-12-20 v1.11.0）
  $('#btn-net-add').addEventListener('click', () => onAddEvent('net'));
  $('#net-new-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) onAddEvent('net');
  });
  for (const list of ['#event-none', '#event-list', '#net-list']) {
    $(list).addEventListener('click', (e) => {
      const t = e.target.closest('[data-pick], [data-rename], [data-remove]');
      if (!t) return;
      if (t.dataset.rename) onRenameEvent(t.dataset.rename);
      else if (t.dataset.remove) onRemoveEvent(t.dataset.remove);
      else onPickEvent(t.dataset.pick);
    });
  }

  $('#btn-build-csv').addEventListener('click', () => {
    const keys = $$('#pending-days input:checked').map((i) => i.value);
    if (!keys.length) {
      toast('書き出す日を選んでください');
      return;
    }
    prepareCsv(keys);
  });
  $('#pending-days').addEventListener('change', () => {
    // 選択を変えたら、作成済みの内容は古くなるので隠す
    state.pendingCsv = null;
    $('#csv-result').hidden = true;
  });
  $('#btn-share-csv').addEventListener('click', shareCsv);
  $('#exported-days').addEventListener('click', async (e) => {
    const re = e.target.closest('[data-reexport]');
    const un = e.target.closest('[data-unexport]');
    const fix = e.target.closest('[data-resolve]');
    if (fix) {
      // freee 側の金額を手で直したときに、書き出し記録を今の金額に合わせて「変更あり」を消す（2026-12-13 追加）
      const key = fix.dataset.resolve;
      const day = summarizeByDay(state.sales).get(key);
      const total = day ? day.total : 0;
      if (confirm(`freee会計の取引を、今の金額（${yen(total)}）に直しましたか？\n「はい」で、この日の「変更あり」の表示を消します。`)) {
        const rec = { ...state.exports.get(key), total, byRate: day ? { ...day.byRate } : {}, resolvedAt: `${jstTimestamp()} JST` };
        await db.putExports([rec]);
        state.exports.set(key, rec);
        sync.enqueueMarks([rec]).catch((err) => logError('書き出しの印の同期に失敗', err));
        log(`変更ありを修正済みに day=${key} total=${total}`);
        renderExport();
      }
    }
    if (re) {
      const ok = confirm('この日はすでに書き出し済みです。\nfreeeに同じ内容を2回取り込むと、売上が二重に登録されます。\n（freee側で前回の取り込みを削除してから取り込み直す場合などに使ってください）\n再出力しますか？');
      if (ok) prepareCsv([re.dataset.reexport]);
    }
    if (un && confirm('この日を「未書き出し」に戻しますか？\n（freeeへの取り込みに失敗した場合などに使います）')) {
      await db.deleteExport(un.dataset.unexport);
      state.exports.delete(un.dataset.unexport);
      sync.enqueueMarkDeletion(un.dataset.unexport).catch((err) => logError('書き出しの印の同期に失敗', err));
      renderExport();
    }
  });

  $('#btn-detail-csv').addEventListener('click', () => {
    const month = $('#detail-month').value; // 例: "2026-12"
    const sales = state.sales.filter((s) => !month || s.dayKey.startsWith(month));
    if (!sales.length) {
      toast('この月の会計はありません');
      return;
    }
    saveFile(`regi_meisai_${month ? month.replace('-', '') : 'all'}.csv`, buildDetailCsv(sales, state.events), 'text/csv').then((ok) => ok && toast('明細CSVを保存しました'));
  });

  $('#btn-backup').addEventListener('click', () => {
    const text = buildBackup({ sales: state.sales, exports: [...state.exports.values()], settings: state.settings, presets: state.presets, categories: state.categories, expenses: getExpenses(), events: state.events });
    saveFile(`regi_backup_${dayKey().replaceAll('-', '')}.json`, text, 'application/json').then((ok) => {
      if (!ok) return;
      localStorage.setItem('regi.lastBackup', `${jstTimestamp()} JST`);
      renderStorageStatus();
      toast('バックアップを保存しました');
    });
  });
  $('#in-restore').addEventListener('change', onRestore);

  $('#btn-save-settings').addEventListener('click', onSaveSettings);
  $('#btn-reset-settings').addEventListener('click', () => {
    if (!confirm('freee取り込みの設定を初期値に戻しますか？')) return;
    state.settings = { ...DEFAULT_SETTINGS };
    saveSettings(state.settings);
    sync.enqueueConfig('settings').catch((e) => logError('設定の同期に失敗', e));
    renderSettings();
  });
  $('#btn-add-preset').addEventListener('click', onAddPreset);
  $('#preset-list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-preset-del]');
    const up = e.target.closest('[data-preset-up]');
    if (del) {
      const p = state.presets[Number(del.dataset.presetDel)];
      if (p && confirm(`「${p.name}」を削除しますか？`)) state.presets.splice(Number(del.dataset.presetDel), 1);
    }
    if (up) {
      const i = Number(up.dataset.presetUp);
      if (i > 0) [state.presets[i - 1], state.presets[i]] = [state.presets[i], state.presets[i - 1]];
    }
    if (del || up) {
      savePresets(state.presets);
      sync.enqueueConfig('presets').catch((err) => logError('よく使う商品の同期に失敗', err));
      renderSettings();
      renderPresets();
    }
  });

  // 「使い方」ボタン（上部バー・設定画面）
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-manual]');
    if (btn) openManual(btn.dataset.manual);
  });
  $('#btn-close-manual').addEventListener('click', () => {
    $('#modal-manual').hidden = true;
  });

  window.addEventListener('online', updateNetStatus);
  window.addEventListener('offline', updateNetStatus);
  // 日付が変わったときや、しばらく閉じていたあとに戻ったときに「本日」の表示を更新する
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      updateTodaySummary();
      applyMode(); // 売上入力モードの「今日」も新しい日付にする（2026-12-13 v1.5.0）
      refreshExpenseDate(); // 経費の日付も（2026-12-13 v1.6.0）
      renderEventChip(); // 前の日に選んだイベントの表示（2026-12-15 v1.8.0）
    }
  });

  $('#btn-reload').addEventListener('click', () => {
    if (state.cart.length && !confirm('カートに商品があります。再読み込みするとカートは空になります。よろしいですか？')) return;
    location.reload();
  });
  bindSyncEvents();
  $('#btn-save-exp-settings').addEventListener('click', onSaveSettings);
  // 経費の画面（2026-12-13 v1.6.0）
  initExpenses({
    toast,
    buildKeypad,
    applyKey,
    saveFile,
    settings: () => state.settings,
    isActive: (tab) => state.tab === tab,
  });
}

// ───────────────────────── オフライン対応 ─────────────────────────

function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker
    .register('./sw.js')
    .then(() => log('Service Worker 登録完了'))
    .catch((e) => logError('Service Worker 登録失敗', e));
  // 新しい版が有効になったら知らせる（会計中に勝手に再読み込みしないよう、ボタンで反映）
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) $('#update-banner').hidden = false;
  });
}

async function requestPersistentStorage() {
  // ブラウザに「このデータは消さないで」と依頼する（許可されるかはブラウザ次第）
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      const granted = await navigator.storage.persist();
      log(`永続ストレージ要求 granted=${granted}`);
    }
  } catch (e) {
    logError('永続ストレージ要求に失敗', e);
  }
}

async function init() {
  bindEvents();
  updateNetStatus();
  try {
    await loadData();
    await loadExpenses(); // 経費（2026-12-13 v1.6.0）
  } catch (e) {
    logError('データの読み込みに失敗', e);
    alert('データを読み込めませんでした。プライベートブラウズでは使えません。ホーム画面のアイコンから起動してください。');
  }
  renderAll();
  setupServiceWorker();
  const ev = activeEvent();
  if (ev && state.currentEvent.since && state.currentEvent.since < dayKey()) {
    // 終わったイベントを選んだままにして、ふだんの売上がイベントに入らないように知らせる（2026-12-15 v1.8.0）
    toast(`${kindOf(ev) === 'net' ? 'ネット' : 'イベント'}「${ev.name}」を選んだままです。終わっていれば、カートの上のボタンから「店舗」に戻してください`);
  }
  requestPersistentStorage();
  log(`起動 version=${APP_VERSION} sales=${state.sales.length}`);

  // iCloud 同期（2026-12-13 v1.4.0）。サインイン画面から戻ってきたとき（#sync）は、設定画面の同期欄を開く
  const returned = location.hash === '#sync';
  if (returned) {
    history.replaceState(null, '', location.pathname + location.search);
    showSyncPanel();
  }
  sync.onStatus(renderSync);
  sync.onData((changes) => onSyncData(changes).catch((e) => logError('同期データの反映に失敗', e)));
  sync.startAutoSync();
  renderSync();
  sync.start({ returned }).catch((e) => logError('同期の開始に失敗', e));
}

init();
