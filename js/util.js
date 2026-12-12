// 共通ユーティリティ（日本時間・金額表示・ログ・CSV・HTMLエスケープ）
// 理由: 端末のタイムゾーン設定に関係なく、売上日とログ時刻を常に日本時間（JST）で扱うため。
//       金額はすべて円の整数で扱い、小数（浮動小数点）を使わないことで端数誤差を防ぐ
// 変更日: 2026-12-13

const TZ = 'Asia/Tokyo';

const partsFormatter = new Intl.DateTimeFormat('ja-JP', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
});

/** Date を JST の各部品（文字列）に分解する */
export function jstParts(date = new Date()) {
  const p = {};
  for (const { type, value } of partsFormatter.formatToParts(date)) p[type] = value;
  return p; // { year, month, day, hour, minute, second, weekday }
}

/** "2026-12-13" 形式の日付キー（日次集計の単位） */
export function dayKey(date = new Date()) {
  const p = jstParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

/** "14:05" 形式の時刻 */
export function jstTime(date = new Date()) {
  const p = jstParts(date);
  return `${p.hour}:${p.minute}`;
}

/** "2026-12-13 14:05:09" 形式（ログ用） */
export function jstTimestamp(date = new Date()) {
  const p = jstParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** "2026-12-13" → "12月13日(日)" */
export function displayDay(key) {
  const [y, m, d] = key.split('-').map(Number);
  // 正午（JST）にしておけば、どのタイムゾーンで解釈しても日付がずれない
  const date = new Date(Date.UTC(y, m - 1, d, 3, 0, 0));
  const p = jstParts(date);
  return `${m}月${d}日(${p.weekday})`;
}

/** "2026-12-13" → "2026/12/13"（freee の日付形式） */
export function slashDate(key) {
  return key.replaceAll('-', '/');
}

const yenFormatter = new Intl.NumberFormat('ja-JP');

/** 1234 → "¥1,234" */
export function yen(value) {
  const n = Math.trunc(Number(value) || 0);
  return `${n < 0 ? '-' : ''}¥${yenFormatter.format(Math.abs(n))}`;
}

/** 日本時間つきでコンソールにログを出す（個人情報や金額以外の秘密は出さない） */
export function log(message, ...rest) {
  console.log(`[${jstTimestamp()} JST] ${message}`, ...rest);
}

export function logError(message, ...rest) {
  console.error(`[${jstTimestamp()} JST] ${message}`, ...rest);
}

/** 画面に差し込む文字列のエスケープ（品名に < や & が入っても表示が崩れないように） */
export function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** CSV の1項目をエスケープする（カンマ・ダブルクォート・改行を含む場合は囲む） */
export function csvCell(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/**
 * 2次元配列を CSV 文字列にする
 * freee が配布しているサンプルに合わせ、UTF-8（BOM付き）・改行は CRLF にする
 */
export function toCsv(rows) {
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** ランダムなID（会計ごとの識別子） */
export function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
