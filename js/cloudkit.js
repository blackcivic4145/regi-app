// iCloud（CloudKit Web Services）との通信
// 理由: iPhone と iPad の売上を iCloud で同期するため。
//       外部ライブラリ（CloudKit JS）は使わず、Apple が公開している HTTP の仕組みを直接呼ぶ。
//       こうすると、会計中のオフライン時に読み込めないライブラリでアプリが止まることがなく、
//       ホーム画面アプリでのサインインの流れ（リダイレクト）も自分で制御できる
//
// 仕組みの要点（Apple の CloudKit Web Services Reference より）
//   - URL: https://api.apple-cloudkit.com/database/1/[コンテナ]/[環境]/[データベース]/[操作]?ckAPIToken=…&ckWebAuthToken=…
//   - サインインしていないと AUTHENTICATION_REQUIRED と redirectURL が返る → その URL で Apple ID サインイン
//   - サインイン後、戻り先 URL に ckWebAuthToken（または ckSession）が付いて戻ってくる
//   - トークンは1回の通信ごとに新しいものが返り（応答ヘッダー X-Apple-CloudKit-Web-Auth-Token）、古いものは使えなくなる
//   - トークンの有効期間は30分。サインイン時に「サインインしたままにする」を選ぶと2週間
// 変更日: 2026-12-13

import { CLOUD_CONFIG } from './cloud-config.js';
import { log, logError, newId } from './util.js';

const API_BASE = 'https://api.apple-cloudkit.com/database/1';
const TOKEN_KEY = 'regi.ck.webAuthToken';
const OVERRIDE_KEY = 'regi.ck.override';
const RETURN_KEY = 'regi.ck.returnTo';
const DEVICE_KEY = 'regi.deviceId';

/** 直近の通信で、新しいトークンが応答ヘッダーで受け取れたか（試験の確認用） */
export const diagnostics = { lastTokenHeaderSeen: null, lastContentType: null };

export class CloudKitError extends Error {
  constructor(message, { status = 0, code = '', redirectURL = '', detail = null } = {}) {
    super(message);
    this.name = 'CloudKitError';
    this.status = status;
    this.code = code;
    this.redirectURL = redirectURL;
    this.detail = detail;
  }
}

// ───────── 設定・トークン・端末ID ─────────

/** 設定ファイルの値に、端末で入力した値（試験用の上書き）を重ねて返す */
export function getConfig() {
  let override = {};
  try {
    override = JSON.parse(localStorage.getItem(OVERRIDE_KEY) || '{}');
  } catch {
    override = {};
  }
  return {
    ...CLOUD_CONFIG,
    ...(override.containerId ? { containerId: override.containerId } : {}),
    ...(override.apiToken ? { apiToken: override.apiToken } : {}),
  };
}

export function saveOverride({ containerId = '', apiToken = '' }) {
  localStorage.setItem(OVERRIDE_KEY, JSON.stringify({ containerId: containerId.trim(), apiToken: apiToken.trim() }));
}

export function isConfigured() {
  const c = getConfig();
  return /^iCloud\./.test(c.containerId) && c.apiToken.length > 10;
}

export function getWebAuthToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setWebAuthToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
}

export function clearWebAuthToken() {
  localStorage.removeItem(TOKEN_KEY);
}

/** 端末ごとの識別子（どの端末が書き込んだかを記録するため） */
export function deviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = newId();
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

/** ログに出すときはトークンの先頭だけにする（トークンそのものをログに残さないため） */
export function maskToken(token) {
  return token ? `${token.slice(0, 6)}…（${token.length}文字）` : '（なし）';
}

// ───────── 通信の共通処理 ─────────

/**
 * CloudKit Web Services を呼ぶ
 * 送信形式は JSON（application/json）。もしブラウザの制限（CORS）で失敗した場合は、
 * 事前確認が不要な text/plain で1回だけ送り直す
 */
async function call(path, { method = 'POST', body = null, database = 'private', auth = true } = {}) {
  const cfg = getConfig();
  if (!isConfigured()) throw new CloudKitError('iCloud の設定（コンテナID・APIトークン）がまだ入っていません', { code: 'NOT_CONFIGURED' });
  let url = `${API_BASE}/${cfg.containerId}/${cfg.environment}/${database}/${path}?ckAPIToken=${encodeURIComponent(cfg.apiToken)}`;
  const token = auth ? getWebAuthToken() : '';
  // encodeURIComponent で + / = もそれぞれ %2B %2F %3D に変換される（Apple の指示どおり）
  if (token) url += `&ckWebAuthToken=${encodeURIComponent(token)}`;

  const send = (contentType) =>
    fetch(url, {
      method,
      headers: body ? { 'Content-Type': contentType } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      cache: 'no-store',
    });

  let res;
  try {
    res = await send('application/json');
    diagnostics.lastContentType = 'application/json';
  } catch (e) {
    if (!body) throw new CloudKitError(`iCloud に接続できませんでした（${e.message}）`, { code: 'NETWORK' });
    logError(`CloudKit 送信失敗（JSON）。text/plain で再送します: ${e.message}`);
    try {
      res = await send('text/plain;charset=UTF-8');
      diagnostics.lastContentType = 'text/plain';
    } catch (e2) {
      throw new CloudKitError(`iCloud に接続できませんでした（${e2.message}）`, { code: 'NETWORK' });
    }
  }

  // 新しいトークンが返ってきたら、すぐに入れ替える（古いトークンは使えなくなるため）
  const rotated = res.headers.get('X-Apple-CloudKit-Web-Auth-Token');
  diagnostics.lastTokenHeaderSeen = !!rotated;
  if (rotated && auth) setWebAuthToken(rotated);

  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  if (!res.ok || data.serverErrorCode) {
    const code = data.serverErrorCode || `HTTP_${res.status}`;
    if (code === 'AUTHENTICATION_REQUIRED' || res.status === 421) {
      if (auth && token) clearWebAuthToken();
      throw new CloudKitError('Apple ID でのサインインが必要です', { status: res.status, code: 'AUTHENTICATION_REQUIRED', redirectURL: data.redirectURL || '' });
    }
    throw new CloudKitError(`iCloud からエラーが返りました: ${code}${data.reason ? `（${data.reason}）` : ''}`, { status: res.status, code, detail: data });
  }
  return data;
}

// ───────── サインイン ─────────

/** サインイン中のユーザーを確認する。未サインインなら AUTHENTICATION_REQUIRED の CloudKitError */
export async function currentUser() {
  if (!getWebAuthToken()) {
    throw new CloudKitError('Apple ID でのサインインが必要です', { code: 'AUTHENTICATION_REQUIRED' });
  }
  return call('users/current', { method: 'GET' });
}

/**
 * Apple ID のサインイン画面へ移動する
 * 戻り先（サインイン後に開くページ）を覚えておき、cloud-callback.html から戻す
 */
export async function startSignIn(returnTo) {
  localStorage.setItem(RETURN_KEY, returnTo);
  try {
    await call('users/current', { method: 'GET', auth: false });
    throw new CloudKitError('サインイン画面のアドレスを受け取れませんでした', { code: 'NO_REDIRECT' });
  } catch (e) {
    if (e.redirectURL) {
      log('Apple ID サインイン画面へ移動');
      location.href = e.redirectURL;
      return;
    }
    throw e;
  }
}

/** サインイン後の戻り先（cloud-callback.html が使う） */
export function takeReturnTo(fallback) {
  const to = localStorage.getItem(RETURN_KEY) || fallback;
  localStorage.removeItem(RETURN_KEY);
  return to;
}

export function signOut() {
  clearWebAuthToken();
  log('iCloud からサインアウト（この端末のトークンを削除）');
}

// ───────── ゾーン・レコード ─────────

/** 売上用のゾーンがなければ作る（変更の取得はゾーン単位でしかできないため、専用ゾーンを使う） */
export async function ensureZone(zoneName = getConfig().zoneName) {
  const found = await call('zones/lookup', { body: { zones: [{ zoneName }] } });
  const z = found.zones && found.zones[0];
  if (z && !z.serverErrorCode) return { created: false };
  const made = await call('zones/modify', { body: { operations: [{ operationType: 'create', zone: { zoneID: { zoneName } } }] } });
  const r = made.zones && made.zones[0];
  if (r && r.serverErrorCode) throw new CloudKitError(`ゾーンを作れませんでした: ${r.serverErrorCode}`, { code: r.serverErrorCode, detail: r });
  return { created: true };
}

/**
 * レコードの書き込み・削除
 * @param operations [{ operationType: 'forceReplace' | 'forceDelete', record: { recordType, recordName, fields } }]
 * @returns 操作ごとの結果（失敗した操作には serverErrorCode が入る）
 */
export async function modifyRecords(operations, zoneName = getConfig().zoneName) {
  const res = await call('records/modify', { body: { operations, zoneID: { zoneName }, atomic: false } });
  return res.records || [];
}

export async function lookupRecords(recordNames, zoneName = getConfig().zoneName) {
  const res = await call('records/lookup', { body: { records: recordNames.map((recordName) => ({ recordName })), zoneID: { zoneName } } });
  return res.records || [];
}

/**
 * 前回からの変更を取得する（syncToken が空なら全件）
 * @returns {{ records, syncToken, moreComing }}
 */
export async function fetchZoneChanges(syncToken = null, zoneName = getConfig().zoneName) {
  const zone = { zoneID: { zoneName } };
  if (syncToken) zone.syncToken = syncToken;
  const res = await call('changes/zone', { body: { zones: [zone] } });
  const z = (res.zones && res.zones[0]) || {};
  if (z.serverErrorCode) throw new CloudKitError(`変更の取得に失敗しました: ${z.serverErrorCode}`, { code: z.serverErrorCode, detail: z });
  return { records: z.records || [], syncToken: z.syncToken || null, moreComing: !!z.moreComing };
}

/** 文字列・数値の値を CloudKit のフィールド形式 { name: { value } } にする */
export function toFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = { value: v };
  return fields;
}

/** CloudKit のフィールド形式から値だけを取り出す */
export function fromFields(fields = {}) {
  const obj = {};
  for (const [k, v] of Object.entries(fields)) obj[k] = v && 'value' in v ? v.value : v;
  return obj;
}
