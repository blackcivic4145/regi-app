// iCloud（CloudKit）接続テスト画面の動き
// 理由: 本番の自動同期を作る前に、実際の端末で「サインイン → 書き込み → 読み込み → 変更の取得 → 削除」が
//       通るかを1つずつ確かめ、結果をログで開発者に送れるようにするため。
//       ここで書き込むレコードの型（RegiItem）と項目は、本番の同期で使うものと同じにしてある。
// 変更日: 2026-12-13
//   2026-12-13 修正: Web 経由の書き込みではデータの型が自動で作られなかった（NOT_FOUND: could not find record_type）。
//   CloudKit Console で型を手で登録する手間を減らすため、売上・書き出し記録・設定を1つの型 RegiItem にまとめ、
//   kind 項目（sale / mark / config）で種類を区別する

import {
  getConfig, isConfigured, saveOverride, getWebAuthToken, setWebAuthToken, maskToken, diagnostics,
  currentUser, startSignIn, signOut, ensureZone, modifyRecords, lookupRecords, fetchZoneChanges,
  toFields, fromFields, deviceId, CloudKitError,
} from './cloudkit.js';
import { jstTimestamp } from './util.js';

const $ = (s) => document.querySelector(s);
/** CloudKit Console で登録するレコードの型（項目: kind, payload, dayKey, deleted, updatedAt, deviceId） */
const RECORD_TYPE = 'RegiItem';
const lines = [];
/** 最後に確認できたサインイン状態の表示（テスト後も表示を保つため） */
let lastUserText = null;

function addLog(message) {
  const line = `[${jstTimestamp()} JST] ${message}`;
  lines.push(line);
  console.log(line);
  const box = $('#logbox');
  box.textContent = lines.join('\n');
  box.scrollTop = box.scrollHeight;
}

function standalone() {
  return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
}

function renderStatus(userText) {
  if (userText !== undefined) lastUserText = userText;
  if (!getWebAuthToken()) lastUserText = null;
  const cfg = getConfig();
  $('#st-mode').textContent = standalone() ? 'ホーム画面のアプリ' : 'Safari（ブラウザ）';
  $('#st-net').textContent = navigator.onLine ? 'オンライン' : 'オフライン（テストにはネットが必要です）';
  $('#st-container').textContent = cfg.containerId || '（未設定）';
  $('#st-env').textContent = cfg.environment === 'production' ? '本番（production）' : '開発（development）';
  $('#st-auth').textContent = lastUserText ?? (getWebAuthToken() ? 'トークンあり（未確認）' : 'サインインしていません');
}

function describeError(e) {
  if (e instanceof CloudKitError) {
    return `${e.message} [code=${e.code}${e.status ? ` status=${e.status}` : ''}]${e.detail ? ` detail=${JSON.stringify(e.detail).slice(0, 300)}` : ''}`;
  }
  return `${e?.name || 'Error'}: ${e?.message || e}`;
}

/** サインイン中のユーザーを確認して表示する */
async function checkUser() {
  if (!isConfigured()) {
    addLog('設定が入っていません（コンテナID・APIトークン）');
    renderStatus();
    return null;
  }
  try {
    const user = await currentUser();
    const name = user.userRecordName || '';
    const shown = name ? `サインイン中（ユーザー ${name.slice(0, 8)}…）` : 'サインイン中';
    addLog(`サインイン確認OK: ${shown} / 新トークンのヘッダー=${diagnostics.lastTokenHeaderSeen} / 送信形式=${diagnostics.lastContentType}`);
    renderStatus(shown);
    return user;
  } catch (e) {
    addLog(`サインイン確認: ${describeError(e)}`);
    renderStatus(null);
    return null;
  }
}

// ───────── 書き込み・読み込みテスト ─────────

const STEPS = [
  '設定とサインインの確認',
  '売上用の区画（ゾーン）を用意',
  'テストデータを3件書き込み',
  '書き込んだデータを読み込み',
  '変更の一覧を取得',
  'テストデータを削除',
  '削除が変更の一覧に出るか確認',
];

function showStep(i, ok, note = '') {
  const li = $('#results').children[i];
  li.innerHTML = `<span class="${ok ? 'ok' : 'ng'}">${ok ? '✓ OK' : '✕ NG'}</span>　${STEPS[i]}${note ? `<br><span class="muted small">${note}</span>` : ''}`;
}

async function runTest() {
  const btn = $('#btn-run');
  btn.disabled = true;
  $('#results').innerHTML = STEPS.map((s) => `<li class="muted">…　${s}</li>`).join('');
  addLog(`テスト開始 起動=${standalone() ? 'ホーム画面' : 'Safari'} 環境=${getConfig().environment} 端末=${deviceId().slice(0, 8)}`);
  const now = Date.now();
  const dev = deviceId();
  // 本番の同期で使うのと同じ型・項目でテスト用レコードを作る（名前の先頭を test- にして区別する）
  const names = { sale: `test-sale-${dev}`, mark: `test-mark-${dev}`, config: `test-config-${dev}` };
  const testSale = { id: names.sale, test: true, total: 123, lines: [{ name: 'テスト', unitPrice: 123, quantity: 1, taxRate: 10 }] };
  let step = 0;
  try {
    // 1
    const user = await checkUser();
    if (!user) throw new Error('サインインできていません。先に「Apple ID でサインイン」を押してください');
    showStep(step++, true);
    // 2
    const z = await ensureZone();
    addLog(`ゾーン: ${z.created ? '新しく作成しました' : 'すでにありました'}`);
    showStep(step++, true, z.created ? '新しく作成' : 'すでにあり');
    // 3
    const written = await modifyRecords([
      { operationType: 'forceReplace', record: { recordType: RECORD_TYPE, recordName: names.sale, fields: toFields({ kind: 'sale', payload: JSON.stringify(testSale), dayKey: '2000-01-01', deleted: 0, updatedAt: now, deviceId: dev }) } },
      { operationType: 'forceReplace', record: { recordType: RECORD_TYPE, recordName: names.mark, fields: toFields({ kind: 'mark', payload: JSON.stringify({ dayKey: '2000-01-01', total: 123 }), dayKey: '2000-01-01', deleted: 0, updatedAt: now, deviceId: dev }) } },
      { operationType: 'forceReplace', record: { recordType: RECORD_TYPE, recordName: names.config, fields: toFields({ kind: 'config', payload: JSON.stringify({ test: true }), dayKey: '', deleted: 0, updatedAt: now, deviceId: dev }) } },
    ]);
    const writeErrors = written.filter((r) => r.serverErrorCode);
    if (writeErrors.length) {
      const noType = writeErrors.some((r) => /record_type|field/i.test(r.reason || ''));
      const hint = noType ? '（CloudKit Console で RegiItem の型と6つの項目が登録されているか確認してください）' : '';
      throw new Error(`書き込みエラー${hint}: ${writeErrors.map((r) => `${r.recordName.slice(0, 16)}…=${r.serverErrorCode}(${r.reason || ''})`).join(', ')}`);
    }
    addLog(`書き込みOK: ${written.length}件`);
    showStep(step++, true, `${written.length}件`);
    // 4
    const looked = await lookupRecords([names.sale]);
    const back = fromFields(looked[0] && looked[0].fields);
    const same = back.payload === JSON.stringify(testSale) && Number(back.updatedAt) === now;
    addLog(`読み込み: ${same ? '書いた内容と一致' : `内容が違います ${JSON.stringify(back).slice(0, 200)}`}`);
    if (!same) throw new Error('読み込んだ内容が書いた内容と一致しません');
    showStep(step++, true, '書いた内容と一致');
    // 5
    let changes = await fetchZoneChanges(null);
    let all = [...changes.records];
    let guard = 0;
    while (changes.moreComing && guard++ < 20) {
      changes = await fetchZoneChanges(changes.syncToken);
      all = all.concat(changes.records);
    }
    const mine = all.filter((r) => Object.values(names).includes(r.recordName));
    addLog(`変更の一覧: 全${all.length}件（うちテスト${mine.length}件） syncToken=${changes.syncToken ? 'あり' : 'なし'}`);
    if (!changes.syncToken) throw new Error('変更の一覧に syncToken がありません');
    showStep(step++, true, `全${all.length}件`);
    const tokenAfterWrite = changes.syncToken;
    // 6
    const removed = await modifyRecords(Object.values(names).map((recordName) => ({ operationType: 'forceDelete', record: { recordName } })));
    const delErrors = removed.filter((r) => r.serverErrorCode);
    if (delErrors.length) throw new Error(`削除エラー: ${delErrors.map((r) => `${r.recordName}=${r.serverErrorCode}`).join(', ')}`);
    addLog(`削除OK: ${removed.length}件`);
    showStep(step++, true);
    // 7
    const after = await fetchZoneChanges(tokenAfterWrite);
    const deletedSeen = after.records.filter((r) => Object.values(names).includes(r.recordName) && r.deleted);
    addLog(`削除後の変更: ${after.records.length}件（削除の印つき ${deletedSeen.length}件） 例=${JSON.stringify(after.records[0] || {}).slice(0, 160)}`);
    showStep(step++, deletedSeen.length > 0, deletedSeen.length ? `${deletedSeen.length}件` : '削除の印が見つかりません（同期の作り方を調整します）');
    addLog(`テスト完了 / 新トークンのヘッダー=${diagnostics.lastTokenHeaderSeen} / 送信形式=${diagnostics.lastContentType}`);
  } catch (e) {
    if (step < STEPS.length) showStep(step, false, describeError(e));
    addLog(`テスト中止（${STEPS[step] || ''}）: ${describeError(e)}`);
  } finally {
    btn.disabled = false;
    renderStatus();
  }
}

// ───────── ボタン ─────────

$('#btn-signin').addEventListener('click', async () => {
  try {
    addLog(`サインイン開始 起動=${standalone() ? 'ホーム画面' : 'Safari'}`);
    await startSignIn('./cloud-test.html');
  } catch (e) {
    addLog(`サインイン開始に失敗: ${describeError(e)}`);
  }
});
$('#btn-check').addEventListener('click', checkUser);
$('#btn-signout').addEventListener('click', () => {
  signOut();
  addLog('サインアウトしました');
  renderStatus();
});
$('#btn-run').addEventListener('click', runTest);
$('#btn-copylog').addEventListener('click', async () => {
  const text = `かんたんレジ iCloudテストのログ\n${navigator.userAgent}\n${lines.join('\n')}`;
  try {
    await navigator.clipboard.writeText(text);
    $('#btn-copylog').textContent = 'コピーしました';
  } catch {
    prompt('長押しでコピーしてください', text);
  }
});
$('#btn-paste').addEventListener('click', async () => {
  const t = $('#in-token').value.trim();
  if (!t) return;
  setWebAuthToken(t);
  $('#in-token').value = '';
  addLog(`貼り付けたトークンを保存しました ${maskToken(t)}`);
  await checkUser();
});
$('#btn-save-config').addEventListener('click', () => {
  saveOverride({ containerId: $('#in-container').value, apiToken: $('#in-apitoken').value });
  $('#in-apitoken').value = '';
  addLog(`設定を保存しました コンテナ=${getConfig().containerId}`);
  renderStatus();
});
window.addEventListener('online', () => renderStatus());
window.addEventListener('offline', () => renderStatus());

// 起動時：設定と、すでにサインイン済みかを確認する
$('#in-container').value = getConfig().containerId;
renderStatus();
addLog(`画面を開きました 起動=${standalone() ? 'ホーム画面' : 'Safari'} 設定=${isConfigured() ? 'あり' : 'なし'} トークン=${getWebAuthToken() ? 'あり' : 'なし'}`);
if (isConfigured() && getWebAuthToken()) checkUser();
