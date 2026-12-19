// iCloud 自動同期（2026-12-13 v1.4.0 追加）
// 理由: 同じ Apple ID でサインインした iPhone と iPad の間で、売上・書き出し済みの印・カテゴリー・
//       よく使う商品・freee取り込みの設定を自動でそろえるため。
//       会計はこれまでどおり端末内に保存し（オフラインでも会計できる）、つながったときに iCloud とやり取りする
//
// 仕組み
//   - 端末で起きた変更（会計・取消・書き出しの印・設定の変更）は、まず送信待ち（IndexedDB の outbox）に貯める
//   - 同期は「iCloud から取り込み → 送信待ちを送る」の順。取り込みは前回からの差分だけ（syncToken）
//   - iCloud 側では、1件ずつ RegiItem 型のレコードとして持つ
//       sale-<会計ID>       kind=sale    payload=会計のJSON          deleted=1 なら取り消し済み
//       mark-<日付>         kind=mark    payload=書き出し記録のJSON   deleted=1 なら「未書き出しに戻す」
//       config-categories / config-presets / config-settings      kind=config  payload=一覧や設定のJSON
//       exp-<経費ID>        kind=expense payload=経費のJSON（写真は含めない）deleted=1 なら削除済み（2026-12-13 v1.6.0 追加）
//       config-events       kind=config  payload=イベントの一覧（2026-12-15 v1.8.0 追加）
//   - 削除は CloudKit の削除ではなく deleted=1 の印で残す（あとから同期した端末にも取り消しが伝わるように）
//   - 会計は後から内容が変わらないので、取り消しが常に優先。書き出しの印と設定は、新しく変更したほう（updatedAt）を採用
//   - ただし会計のイベントだけは後から付け直せるので、付け直した時刻（会計の eventAt）が新しいほうを採用（2026-12-15 v1.8.0）
//   - 経費は直せるので、新しく変更したほう（updatedAt）を採用。ただし削除は常に優先（消した経費を生き返らせない）
//   - 初めて同期するときは、iCloud の内容を先に取り込み、設定類はこの端末の内容と合わせてから、iCloud にないものを送る
//     （先に同期した端末のカテゴリーなどを、あとから同期した端末の内容で消してしまわないため）

import {
  getConfig, isConfigured, getWebAuthToken, currentUser, startSignIn, signOut, ensureZone, modifyRecords, fetchZoneChanges,
  toFields, fromFields, deviceId, CloudKitError,
} from './cloudkit.js';
import { db } from './db.js';
import { log, logError, jstTimestamp } from './util.js';
import { DEFAULT_SETTINGS, loadSettings, saveSettings, loadPresets, savePresets } from './settings.js';
import { loadCategories, saveCategories } from './categories.js';
import { loadEvents, saveEvents, normalizeEvents, mergeEvents } from './events.js';

/** CloudKit Console で登録したレコードの型（項目: kind, payload, dayKey, deviceId, deleted, updatedAt） */
export const RECORD_TYPE = 'RegiItem';
/** サインイン後に戻ってくるページ（index.html の #sync で、設定画面の同期欄を開く） */
export const RETURN_URL = './index.html#sync';
const STATE_KEY = 'regi.sync.state';
const WANT_KEY = 'regi.sync.wantStart';
/** 1回の送信でまとめるレコード数（CloudKit の上限 200 より少なめにする） */
const BATCH_SIZE = 100;
/** 開いている間に自動で同期する間隔 */
const INTERVAL_MS = 5 * 60 * 1000;
const CONFIG_NAMES = ['categories', 'presets', 'settings', 'events']; // events: 2026-12-15 v1.8.0 追加

// ───────── 同期の状態（端末に保存） ─────────
// { env, container, user, syncToken, initialized, checkUser, lastSyncAt, lastSyncMs }

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
    return s && typeof s === 'object' ? s : null;
  } catch {
    return null;
  }
}

/** 同期中に「同期をやめる」が押されていたら保存しない（false を返す） */
function persist(st) {
  if (!loadState()) return false;
  localStorage.setItem(STATE_KEY, JSON.stringify(st));
  return true;
}

export function isEnabled() {
  return !!loadState();
}

// ───────── 画面への通知 ─────────

const status = { phase: 'idle', pending: 0, error: '' };
const statusListeners = new Set();
const dataListeners = new Set();

/** 同期の状態（表示用）が変わったときに呼ばれる */
export function onStatus(fn) {
  statusListeners.add(fn);
}

/** ほかの端末のデータを取り込んだときに呼ばれる（{ sales, exports, config: Set } で何が変わったかを渡す） */
export function onData(fn) {
  dataListeners.add(fn);
}

export function getStatus() {
  const st = loadState();
  const cfg = getConfig();
  return {
    enabled: !!st,
    signedIn: !!getWebAuthToken(),
    phase: st ? status.phase : 'off',
    pending: status.pending,
    error: status.error,
    lastSyncAt: st?.lastSyncAt || '',
    user: st?.user || '',
    environment: cfg.environment,
    online: navigator.onLine,
  };
}

function emit() {
  const s = getStatus();
  for (const fn of statusListeners) {
    try {
      fn(s);
    } catch (e) {
      logError('同期の表示の更新に失敗', e);
    }
  }
}

function setPhase(phase, error = '') {
  status.phase = phase;
  status.error = error;
  emit();
}

async function refreshPending() {
  try {
    status.pending = await db.countOutbox();
  } catch {
    /* 数えられないときは前の値のまま */
  }
  emit();
}

function notifyData(changes) {
  for (const fn of dataListeners) {
    try {
      fn(changes);
    } catch (e) {
      logError('同期データの画面反映に失敗', e);
    }
  }
}

// ───────── 設定類（カテゴリー・よく使う商品・freee取り込みの設定） ─────────

function readConfig(name) {
  if (name === 'categories') return loadCategories();
  if (name === 'presets') return loadPresets();
  if (name === 'events') return loadEvents();
  return loadSettings();
}

function writeConfig(name, value) {
  if (name === 'categories') saveCategories(value);
  else if (name === 'presets') savePresets(value);
  else if (name === 'events') saveEvents(value);
  else saveSettings(value);
}

/** iCloud から届いた設定を、端末で使える形に整える。使えない内容なら null */
function normalizeConfig(name, v) {
  if (name === 'categories') {
    if (!Array.isArray(v)) return null;
    return v
      .filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string')
      .map((m) => ({
        id: m.id,
        name: m.name,
        children: Array.isArray(m.children) ? m.children.filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string').map((c) => ({ id: c.id, name: c.name })) : [],
      }));
  }
  if (name === 'presets') {
    if (!Array.isArray(v)) return null;
    return v.filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && Number.isFinite(Number(p.price)));
  }
  if (name === 'events') return normalizeEvents(v);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return { ...DEFAULT_SETTINGS, ...v };
}

function isEmptyConfig(name, v) {
  if (name === 'settings') return Object.keys(DEFAULT_SETTINGS).every((k) => v[k] === DEFAULT_SETTINGS[k]);
  return !v.length;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 初回同期のときのカテゴリーの合わせ方
 * iCloud の一覧をもとに、この端末にしかない大・中カテゴリーを後ろに足す（同じ名前は1つにまとめる）
 * @returns {{ categories, idMap }} idMap: この端末のカテゴリーID → 合わせた後のID（よく使う商品の付け替えに使う）
 */
export function mergeCategories(local, remote) {
  const result = remote.map((m) => ({ id: m.id, name: m.name, children: m.children.map((c) => ({ id: c.id, name: c.name })) }));
  const idMap = new Map();
  for (const lm of local) {
    let target = result.find((m) => m.id === lm.id) || result.find((m) => m.name === lm.name);
    if (!target) {
      target = { id: lm.id, name: lm.name, children: [] };
      result.push(target);
    }
    idMap.set(lm.id, target.id);
    for (const lc of lm.children) {
      let tc = target.children.find((c) => c.id === lc.id) || target.children.find((c) => c.name === lc.name);
      if (!tc) {
        tc = { id: lc.id, name: lc.name };
        target.children.push(tc);
      }
      idMap.set(lc.id, tc.id);
    }
  }
  return { categories: result, idMap };
}

/** 初回同期のときのよく使う商品の合わせ方（品名・金額・税率が同じものは1つにまとめる） */
export function mergePresets(local, remote) {
  const key = (p) => `${p.name}\u0000${p.price}\u0000${p.taxRate}`;
  const result = remote.map((p) => ({ ...p }));
  const keys = new Set(result.map(key));
  const ids = new Set(result.map((p) => p.id));
  for (const p of local) {
    if (keys.has(key(p)) || ids.has(p.id)) continue;
    result.push({ ...p });
    keys.add(key(p));
    ids.add(p.id);
  }
  return result;
}

/** 初回同期のときの freee 設定の合わせ方（iCloud 側が初期値のままの項目だけ、この端末の値を使う） */
export function mergeSettings(local, remote) {
  const merged = { ...remote };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (remote[k] === undefined || (remote[k] === DEFAULT_SETTINGS[k] && local[k] !== DEFAULT_SETTINGS[k])) merged[k] = local[k];
  }
  return merged;
}

// ───────── 送信待ちに入れる ─────────

function saleItem(sale) {
  return { recordName: `sale-${sale.id}`, kind: 'sale', payload: JSON.stringify(sale), dayKey: sale.dayKey || '', deleted: 0, updatedAt: Date.now() };
}

function saleTombItem(t) {
  return { recordName: `sale-${t.id}`, kind: 'sale', payload: JSON.stringify({ id: t.id, dayKey: t.dayKey || '' }), dayKey: t.dayKey || '', deleted: 1, updatedAt: t.deletedAt || Date.now() };
}

function markItem(rec) {
  return { recordName: `mark-${rec.dayKey}`, kind: 'mark', payload: JSON.stringify(rec), dayKey: rec.dayKey, deleted: 0, updatedAt: Date.now() };
}

function markDeletedItem(dayKey) {
  return { recordName: `mark-${dayKey}`, kind: 'mark', payload: JSON.stringify({ dayKey }), dayKey, deleted: 1, updatedAt: Date.now() };
}

function expenseItem(exp) {
  return { recordName: `exp-${exp.id}`, kind: 'expense', payload: JSON.stringify(exp), dayKey: exp.dayKey || '', deleted: 0, updatedAt: exp.updatedAt || Date.now() };
}

/** 経費の削除の印。取り消した会計と同じ保存先（tombstones）に、ID を「exp-経費ID」として入れる */
function expenseTombItem(t) {
  const id = t.id.slice(4);
  return { recordName: t.id, kind: 'expense', payload: JSON.stringify({ id, dayKey: t.dayKey || '' }), dayKey: t.dayKey || '', deleted: 1, updatedAt: t.deletedAt || Date.now() };
}

const isExpenseTomb = (t) => t.id.startsWith('exp-');

function configItem(name, value = readConfig(name)) {
  return { recordName: `config-${name}`, kind: 'config', payload: JSON.stringify(value), dayKey: '', deleted: 0, updatedAt: Date.now() };
}

/** 同期がオンのときだけ送信待ちに入れて、少し待ってから同期する（続けて変更したときにまとめて送るため） */
async function enqueue(items) {
  if (!isEnabled() || !items.length) return;
  await db.putOutbox(items);
  await refreshPending();
  requestSync('変更', { delayMs: 1500 });
}

/** 会計を確定したとき */
export function enqueueSale(sale) {
  return enqueue([saleItem(sale)]);
}

/** 会計を取り消したとき（同期がオフでも取り消しの記録は残す。あとで同期を始めたときに伝えるため） */
export async function recordSaleDeletion(sale) {
  const t = { id: sale.id, dayKey: sale.dayKey || '', deletedAt: Date.now() };
  await db.putTombstones([t]);
  await enqueue([saleTombItem(t)]);
}

/** 書き出し済みにした・「修正済みにする」を押したとき */
export function enqueueMarks(records) {
  return enqueue(records.map(markItem));
}

/** 「未書き出しに戻す」を押したとき */
export function enqueueMarkDeletion(dayKey) {
  return enqueue([markDeletedItem(dayKey)]);
}

/** 経費を登録・修正したとき（2026-12-13 v1.6.0） */
export function enqueueExpense(exp) {
  return enqueue([expenseItem(exp)]);
}

/** 経費を削除したとき（同期がオフでも削除の記録は残す） */
export async function recordExpenseDeletion(exp) {
  const t = { id: `exp-${exp.id}`, dayKey: exp.dayKey || '', deletedAt: Date.now() };
  await db.putTombstones([t]);
  await enqueue([expenseTombItem(t)]);
}

/** カテゴリー・よく使う商品・freee取り込みの設定・イベントを変えたとき（name: categories / presets / settings / events） */
export function enqueueConfig(...names) {
  return enqueue(names.map((n) => configItem(n)));
}

/** バックアップから復元したとき（復元した会計・経費は、取り消し済みでもほかの端末にも戻す） */
export async function enqueueRestored(sales, exports, expenses = []) {
  await db.deleteTombstones([...sales.map((s) => s.id), ...expenses.map((e) => `exp-${e.id}`)]);
  await enqueue([...sales.map(saleItem), ...exports.map(markItem), ...expenses.map(expenseItem), ...CONFIG_NAMES.map((n) => configItem(n))]);
}

// ───────── 同期の実行 ─────────

let timer = null;
let running = null;
let rerun = false;

/**
 * 同期を予約する（すぐに・または少し後に）
 * @param minIntervalMs 前回の同期からこの時間がたっていなければ何もしない（画面を切り替えるたびに通信しないため）
 */
export function requestSync(reason, { delayMs = 0, minIntervalMs = 0 } = {}) {
  const st = loadState();
  if (!st) return;
  if (minIntervalMs && Date.now() - (st.lastSyncMs || 0) < minIntervalMs) return;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    syncNow(reason);
  }, delayMs);
}

/** 今すぐ同期する（同期中なら、終わったあとにもう1回） */
export function syncNow(reason = '手動') {
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    let guard = 0;
    do {
      rerun = false;
      await syncOnce(reason);
      reason = '続き';
    } while (rerun && guard++ < 3);
    if (rerun) {
      // やり直しても終わらなかったときは「同期中」のままにせず、エラーとして見せる
      rerun = false;
      setPhase('error', '同期をやり直しましたが、完了しませんでした。しばらくしてから「今すぐ同期」を押してください');
    }
  })().finally(() => {
    running = null;
  });
  return running;
}

class StoppedError extends Error {}

async function syncOnce(reason) {
  let st = loadState();
  if (!st) {
    setPhase('off');
    return;
  }
  if (!isConfigured()) {
    setPhase('error', 'iCloud の設定（コンテナID・APIトークン）が入っていません');
    return;
  }
  if (!navigator.onLine) {
    await refreshPending();
    setPhase('offline');
    return;
  }
  if (!getWebAuthToken()) {
    setPhase('auth');
    return;
  }
  const cfg = getConfig();
  if (st.env !== cfg.environment || st.container !== cfg.containerId) {
    // 開発用 → 本番 などに切り替えたら、新しい保存先へ最初から同期し直す（端末内のデータが元なので消えない）
    log(`同期先が変わりました（${st.env} → ${cfg.environment}）。最初から同期し直します`);
    st = { ...st, env: cfg.environment, container: cfg.containerId, syncToken: null, initialized: false, checkUser: true };
    if (!persist(st)) return;
  }

  setPhase('syncing');
  const changes = { sales: false, exports: false, expenses: false, config: new Set(), received: 0 };
  const started = Date.now();
  try {
    if (!st.user || st.checkUser) {
      const u = await currentUser();
      const name = u.userRecordName || '';
      if (st.user && name && name !== st.user) {
        log('前回と違う Apple ID でサインインしました。最初から同期し直します');
        st.syncToken = null;
        st.initialized = false;
      }
      st.user = name;
      st.checkUser = false;
      if (!persist(st)) throw new StoppedError();
    }
    if (!st.initialized) await initialSync(st, changes);
    else await pull(st, changes, null);
    const sent = await push();
    st.lastSyncMs = Date.now();
    st.lastSyncAt = `${jstTimestamp()} JST`;
    if (!persist(st)) throw new StoppedError();
    log(`同期完了（${reason}） 受信${changes.received}件 送信${sent}件 ${Date.now() - started}ms`);
    await refreshPending();
    setPhase('ok');
  } catch (e) {
    await handleError(e, st);
  } finally {
    if (changes.sales || changes.exports || changes.expenses || changes.config.size) notifyData(changes);
  }
}

async function handleError(e, st) {
  const code = e?.code || '';
  if (e instanceof StoppedError) {
    setPhase('off');
    return;
  }
  if (code === 'AUTHENTICATION_REQUIRED') {
    log('同期: Apple ID のサインインが切れています');
    setPhase('auth');
  } else if (code === 'ZONE_NOT_FOUND' || code === 'USER_DELETED_ZONE') {
    // iCloud 側の区画が消えていた（開発環境のリセットなど）→ 作り直して、端末の内容を送り直す
    log(`同期: 区画が見つからないため作り直します（${code}）`);
    persist({ ...st, syncToken: null, initialized: false });
    rerun = true;
  } else if (code === 'CHANGE_TOKEN_EXPIRED') {
    // 差分の目印が使えなくなった（ほかの端末が区画を作り直した場合など）→ 初回と同じ手順で、取り込みと送り直しをする
    log('同期: 差分の目印が古くなったため、最初から同期し直します');
    persist({ ...st, syncToken: null, initialized: false });
    rerun = true;
  } else if (code === 'NETWORK' || !navigator.onLine) {
    log(`同期: iCloud につながりませんでした（${e.message}）`);
    setPhase(navigator.onLine ? 'error' : 'offline', navigator.onLine ? 'iCloud につながりませんでした。電波のよい所でもう一度お試しください' : '');
  } else {
    logError('同期に失敗', e);
    setPhase('error', e?.message || String(e));
  }
  await refreshPending();
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * iCloud から変更を取り込む
 * @param init 初回同期のときだけ { seen: Set, remoteConfig: {} }（設定類はその場で反映せず、あとで合わせる）
 * @returns 最後に受け取った syncToken
 */
async function pull(st, changes, init) {
  // 端末内の状況を先にまとめて読む（1件ずつ問い合わせると遅いため）
  const sales = await db.getAllSales();
  const local = {
    saleIds: new Set(sales.map((s) => s.id)),
    sales: new Map(sales.map((s) => [s.id, s])), // イベントの付け直しを反映するため（2026-12-15 v1.8.0）
    tombs: new Map((await db.getAllTombstones()).map((t) => [t.id, t])),
    outbox: new Map((await db.getOutbox()).map((o) => [o.recordName, o])),
    exports: new Map((await db.getAllExports()).map((r) => [r.dayKey, r])),
    expenses: new Map((await db.getAllExpenses()).map((e) => [e.id, e])),
  };
  let token = init ? null : st.syncToken || null;
  for (let page = 0; page < 1000; page++) {
    const res = await fetchZoneChanges(token);
    const w = { salesPut: [], salesDelete: [], expensesPut: [], expensesDelete: [], exportsPut: [], exportsDelete: [], tombstonesPut: [], outboxPut: [], outboxDelete: [], config: [] };
    for (const r of res.records) applyRemote(r, local, w, changes, init);
    await db.applyBatch(w);
    for (const [name, value] of w.config) {
      if (same(value, readConfig(name))) continue;
      writeConfig(name, value);
      changes.config.add(name);
      changes.received++;
    }
    token = res.syncToken || token;
    if (!init) {
      // 1ページごとに目印を保存する（途中で切れても、次は続きから取り込めるように）
      st.syncToken = token;
      if (!persist(st)) throw new StoppedError();
    }
    if (!res.moreComing) break;
  }
  return token;
}

/** iCloud のレコード1件を、端末に反映する内容（w）に振り分ける */
function applyRemote(r, local, w, changes, init) {
  const name = String(r.recordName || '');
  const m = /^(sale|mark|config|exp)-(.+)$/.exec(name);
  if (!m) return; // 接続テストのデータ（test-…）などは対象外
  const [, kind, key] = m;
  if (init) init.seen.add(name);
  const hard = r.deleted === true; // CloudKit 自体の削除（CloudKit Console で消した場合など）
  const f = hard ? {} : fromFields(r.fields || {});
  const del = hard || Number(f.deleted) === 1;
  const time = Number(f.updatedAt) || 0;
  const pending = local.outbox.get(name);

  if (kind === 'sale') {
    if (del) {
      // 取り消しが優先：まだ送っていない追加があっても捨てる
      if (pending && !pending.deleted) {
        w.outboxDelete.push(name);
        local.outbox.delete(name);
      }
      if (!local.tombs.has(key)) {
        const t = { id: key, dayKey: f.dayKey || '', deletedAt: time || Date.now() };
        w.tombstonesPut.push(t);
        local.tombs.set(key, t);
      }
      if (local.saleIds.has(key)) {
        w.salesDelete.push(key);
        local.saleIds.delete(key);
        changes.sales = true;
        changes.received++;
      }
      return;
    }
    if (local.tombs.has(key)) {
      // この端末で取り消した会計がまだ iCloud に残っている → 取り消しを送り直す
      if (!pending || !pending.deleted) {
        const item = saleTombItem(local.tombs.get(key));
        w.outboxPut.push(item);
        local.outbox.set(name, item);
      }
      return;
    }
    if (local.saleIds.has(key)) {
      // 会計の中身は変わらないが、イベントだけは後から付け直せる。付け直した時刻が新しいほうを採用（2026-12-15 v1.8.0）
      const remote = parseJson(f.payload);
      const mine = local.sales.get(key);
      if (!remote || remote.id !== key || !mine) return;
      const remoteAt = Number(remote.eventAt) || 0;
      if (remoteAt <= (Number(mine.eventAt) || 0)) return;
      if (pending && !pending.deleted) {
        // まだ送っていない、この端末での付け直しのほうが古い → 送らずに捨てる
        w.outboxDelete.push(name);
        local.outbox.delete(name);
      }
      const updated = { ...mine, eventAt: remoteAt };
      // 2026-12-20 v1.11.0: ネットの種類（kind）も受け取る
      if (remote.event && typeof remote.event.id === 'string') updated.event = { id: remote.event.id, name: String(remote.event.name || ''), ...(remote.event.kind === 'net' ? { kind: 'net' } : {}) };
      else delete updated.event;
      w.salesPut.push(updated);
      local.sales.set(key, updated);
      changes.sales = true;
      changes.received++;
      return;
    }
    const sale = parseJson(f.payload);
    if (!sale || sale.id !== key || !Array.isArray(sale.lines) || typeof sale.dayKey !== 'string') {
      logError(`同期: 読めない会計データを飛ばしました ${name.slice(0, 24)}`);
      return;
    }
    w.salesPut.push(sale);
    local.saleIds.add(key);
    local.sales.set(key, sale);
    changes.sales = true;
    changes.received++;
    return;
  }

  if (kind === 'exp') {
    // 経費（2026-12-13 v1.6.0）
    if (del) {
      if (pending && !pending.deleted) {
        w.outboxDelete.push(name);
        local.outbox.delete(name);
      }
      if (!local.tombs.has(name)) {
        const t = { id: name, dayKey: f.dayKey || '', deletedAt: time || Date.now() };
        w.tombstonesPut.push(t);
        local.tombs.set(name, t);
      }
      if (local.expenses.has(key)) {
        w.expensesDelete.push(key);
        local.expenses.delete(key);
        changes.expenses = true;
        changes.received++;
      }
      return;
    }
    if (local.tombs.has(name)) {
      // この端末で消した経費 → 削除を送り直す
      if (!pending || !pending.deleted) {
        const item = expenseTombItem(local.tombs.get(name));
        w.outboxPut.push(item);
        local.outbox.set(name, item);
      }
      return;
    }
    if (pending) {
      // まだ送っていない修正のほうが新しければ、そちらを残す
      if (pending.updatedAt >= time) return;
      w.outboxDelete.push(name);
      local.outbox.delete(name);
    }
    const exp = parseJson(f.payload);
    if (!exp || exp.id !== key || typeof exp.dayKey !== 'string' || !Number.isInteger(exp.amount)) {
      logError(`同期: 読めない経費データを飛ばしました ${name.slice(0, 24)}`);
      return;
    }
    if (same(local.expenses.get(key), exp)) return;
    w.expensesPut.push(exp);
    local.expenses.set(key, exp);
    changes.expenses = true;
    changes.received++;
    return;
  }

  if (kind === 'mark') {
    if (pending) {
      // まだ送っていない変更のほうが新しければ、そちらを残す（送信で iCloud 側が上書きされる）
      if (pending.updatedAt >= time) return;
      w.outboxDelete.push(name);
      local.outbox.delete(name);
    }
    if (del) {
      if (local.exports.has(key)) {
        w.exportsDelete.push(key);
        local.exports.delete(key);
        changes.exports = true;
        changes.received++;
      }
      return;
    }
    const rec = parseJson(f.payload);
    if (!rec || rec.dayKey !== key) return;
    if (same(local.exports.get(key), rec)) return;
    w.exportsPut.push(rec);
    local.exports.set(key, rec);
    changes.exports = true;
    changes.received++;
    return;
  }

  // config
  if (!CONFIG_NAMES.includes(key) || del) return;
  const value = normalizeConfig(key, parseJson(f.payload));
  if (!value) return;
  if (init) {
    init.remoteConfig[key] = value;
    return;
  }
  if (pending) {
    if (pending.updatedAt >= time) return;
    w.outboxDelete.push(name);
    local.outbox.delete(name);
  }
  w.config.push([key, value]);
}

/** 初めての同期（または同期先が変わったとき） */
async function initialSync(st, changes) {
  log('同期: 初回の同期を始めます');
  await ensureZone();
  // 送信待ちの設定類は、iCloud の内容と合わせ直してから送るので、いったん捨てる
  const cfgPending = (await db.getOutbox()).filter((o) => o.kind === 'config').map((o) => o.recordName);
  if (cfgPending.length) await db.deleteOutbox(cfgPending);

  const init = { seen: new Set(), remoteConfig: {} };
  const token = await pull(st, changes, init);
  const toSend = [];

  // 設定類：iCloud にあれば、この端末の内容と合わせる（どちらの端末で作ったカテゴリーも消さない）
  const rc = init.remoteConfig;
  let categories = loadCategories();
  let idMap = new Map();
  if (rc.categories) ({ categories, idMap } = mergeCategories(categories, rc.categories));
  const remap = (id) => (id && idMap.has(id) ? idMap.get(id) : id || '');
  let presets = loadPresets().map((p) => ({ ...p, majorId: remap(p.majorId), minorId: remap(p.minorId) }));
  if (rc.presets) presets = mergePresets(presets, rc.presets);
  let settings = loadSettings();
  if (rc.settings) settings = mergeSettings(settings, rc.settings);
  let events = loadEvents();
  if (rc.events) events = mergeEvents(events, rc.events);
  for (const [name, merged] of [['categories', categories], ['presets', presets], ['settings', settings], ['events', events]]) {
    if (!same(merged, readConfig(name))) {
      writeConfig(name, merged);
      changes.config.add(name);
    }
    const remote = rc[name];
    if (remote ? !same(merged, remote) : !isEmptyConfig(name, merged)) toSend.push(configItem(name, merged));
  }

  // 端末にあって iCloud にない会計・取り消し・書き出しの印を送る
  for (const s of await db.getAllSales()) if (!init.seen.has(`sale-${s.id}`)) toSend.push(saleItem(s));
  for (const t of await db.getAllTombstones()) {
    if (isExpenseTomb(t)) {
      if (!init.seen.has(t.id)) toSend.push(expenseTombItem(t));
    } else if (!init.seen.has(`sale-${t.id}`)) toSend.push(saleTombItem(t));
  }
  for (const e of await db.getAllExpenses()) if (!init.seen.has(`exp-${e.id}`)) toSend.push(expenseItem(e));
  for (const r of await db.getAllExports()) if (!init.seen.has(`mark-${r.dayKey}`)) toSend.push(markItem(r));
  if (toSend.length) await db.putOutbox(toSend);

  st.syncToken = token;
  st.initialized = true;
  if (!persist(st)) throw new StoppedError();
  log(`同期: 初回の取り込み完了 iCloud側${init.seen.size}件 送る予定${toSend.length}件`);
}

/** 送信待ちを iCloud へ送る。送れた件数を返す */
async function push() {
  const items = (await db.getOutbox()).sort((a, b) => a.updatedAt - b.updatedAt);
  if (!items.length) return 0;
  const dev = deviceId();
  let sent = 0;
  const failures = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE);
    const ops = batch.map((it) => ({
      operationType: 'forceReplace',
      record: {
        recordType: RECORD_TYPE,
        recordName: it.recordName,
        fields: toFields({ kind: it.kind, payload: it.payload, dayKey: it.dayKey || '', deviceId: dev, deleted: it.deleted ? 1 : 0, updatedAt: it.updatedAt }),
      },
    }));
    const results = await modifyRecords(ops);
    const byName = new Map(results.map((r) => [r.recordName, r]));
    const ok = [];
    for (const it of batch) {
      const r = byName.get(it.recordName);
      if (r && !r.serverErrorCode) ok.push(it);
      else failures.push({ code: r?.serverErrorCode || 'NO_RESULT', reason: r?.reason || '' });
    }
    if (ok.length) await db.deleteOutboxIfSame(ok);
    sent += ok.length;
    await refreshPending();
  }
  if (failures.length) {
    if (failures.some((f) => f.code === 'ZONE_NOT_FOUND')) throw new CloudKitError('同期用の区画が見つかりません', { code: 'ZONE_NOT_FOUND' });
    const typeErr = failures.some((f) => /record_type|field/i.test(f.reason));
    const sample = failures
      .slice(0, 3)
      .map((f) => `${f.code}${f.reason ? `（${f.reason}）` : ''}`)
      .join(', ');
    throw new CloudKitError(`${failures.length}件を送れませんでした${typeErr ? '（CloudKit Console の RegiItem の登録を確認してください）' : ''}: ${sample}`, { code: 'PARTIAL_FAILURE' });
  }
  return sent;
}

// ───────── 開始・終了・サインイン ─────────

/**
 * 「同期を始める」
 * サインインしていなければ Apple ID のサインイン画面へ移動し、戻ってきたら続きから始める
 * @returns 'started' | 'redirect'
 */
export async function enable() {
  if (!isConfigured()) throw new Error('iCloud の設定（コンテナID・APIトークン）が入っていません');
  localStorage.setItem(WANT_KEY, '1');
  if (!getWebAuthToken()) {
    await startSignIn(RETURN_URL);
    return 'redirect';
  }
  let user;
  try {
    user = await currentUser();
  } catch (e) {
    if (e.code === 'AUTHENTICATION_REQUIRED') {
      await startSignIn(RETURN_URL);
      return 'redirect';
    }
    throw e;
  }
  const cfg = getConfig();
  localStorage.setItem(
    STATE_KEY,
    JSON.stringify({ env: cfg.environment, container: cfg.containerId, user: user.userRecordName || '', syncToken: null, initialized: false, checkUser: false, lastSyncAt: '', lastSyncMs: 0 }),
  );
  localStorage.removeItem(WANT_KEY);
  log(`iCloud 同期を開始 環境=${cfg.environment}`);
  setPhase('idle');
  syncNow('開始');
  return 'started';
}

/** サインインが切れたときの「Apple ID でサインイン」 */
export function signIn() {
  return startSignIn(RETURN_URL);
}

/** 「同期をやめる」：この端末の同期の記録と送信待ちを消し、サインアウトする（端末内・iCloud の売上は消さない） */
export async function disable() {
  localStorage.removeItem(STATE_KEY);
  localStorage.removeItem(WANT_KEY);
  if (timer) clearTimeout(timer);
  timer = null;
  await db.clearOutbox();
  signOut();
  status.pending = 0;
  setPhase('off');
  log('iCloud 同期をやめました');
}

/**
 * アプリ起動時に呼ぶ
 * @param returned サインイン画面から戻ってきたとき（index.html#sync）は true
 */
export async function start({ returned = false } = {}) {
  status.phase = isEnabled() ? (navigator.onLine ? 'idle' : 'offline') : 'off';
  await refreshPending();
  if (returned && localStorage.getItem(WANT_KEY) && getWebAuthToken() && !isEnabled()) {
    try {
      await enable();
    } catch (e) {
      logError('同期の開始に失敗', e);
      setPhase('error', e?.message || String(e));
    }
    return;
  }
  const st = loadState();
  if (!st) return;
  if (returned) {
    // サインインし直したので、同じ Apple ID かを確かめてから同期する
    st.checkUser = true;
    persist(st);
  }
  syncNow(returned ? 'サインイン' : '起動');
}

/** 自動同期のきっかけ（電波が戻った・画面に戻ってきた・一定時間ごと）を登録する */
export function startAutoSync() {
  window.addEventListener('online', () => {
    emit();
    requestSync('オンライン復帰', { delayMs: 1000 });
  });
  window.addEventListener('offline', () => {
    if (isEnabled() && !running) setPhase('offline');
    else emit();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) requestSync('再表示', { minIntervalMs: 60 * 1000 });
  });
  setInterval(() => {
    if (!document.hidden) requestSync('定期');
  }, INTERVAL_MS);
}
