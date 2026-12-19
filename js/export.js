// 集計と書き出し（freee 取引インポート用CSV・明細CSV・バックアップ）
// 理由: freee 会計の「取引データのインポート」に合わせたファイルを作り、
//       API やサーバーを使わずにレジの売上を freee へ取り込めるようにするため
// 変更日: 2026-12-13

import { eventName, saleKind } from './events.js';
import { toCsv, slashDate, jstTimestamp } from './util.js';
import { kindOf, methodOf, accountFor, walletFor, taxNameFor, isValidExpense } from './expense-model.js';

/** freee 取引インポートの列見出し（freee ヘルプに記載の順番） */
const FREEE_HEADERS_BASE = ['収支区分', '管理番号', '発生日', '決済期日', '取引先コード', '取引先', '勘定科目', '税区分', '金額', '税計算区分', '税額', '備考', '品目', '部門', 'メモタグ'];
const FREEE_HEADERS_SEGMENT = ['セグメント1', 'セグメント2', 'セグメント3'];
const FREEE_HEADERS_PAYMENT = ['決済日', '決済口座', '決済金額'];

/**
 * 会計の配列を日ごとに集計する
 * @returns {Map<string, {dayKey, count, total, byRate: {10?: number, 8?: number}, countByRate, sales}>}
 */
export function summarizeByDay(sales) {
  const days = new Map();
  for (const sale of sales) {
    let d = days.get(sale.dayKey);
    if (!d) {
      d = { dayKey: sale.dayKey, count: 0, total: 0, byRate: {}, countByRate: {}, sales: [] };
      days.set(sale.dayKey, d);
    }
    d.count += 1;
    d.total += sale.total;
    d.sales.push(sale);
    const ratesInSale = new Set();
    for (const line of sale.lines) {
      const sub = line.unitPrice * line.quantity;
      d.byRate[line.taxRate] = (d.byRate[line.taxRate] || 0) + sub;
      ratesInSale.add(line.taxRate);
    }
    for (const r of ratesInSale) d.countByRate[r] = (d.countByRate[r] || 0) + 1;
  }
  for (const d of days.values()) d.sales.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return days;
}

/** 書き出しに必要な設定が足りているか。足りない項目名の配列を返す */
export function missingSettings(settings, needs8) {
  const missing = [];
  if (!settings.accountItem.trim()) missing.push('勘定科目');
  if (!settings.taxName10.trim()) missing.push('税区分（10%）');
  if (needs8 && !settings.taxName8.trim()) missing.push('税区分（8%）');
  if (!settings.wallet.trim()) missing.push('決済口座');
  return missing;
}

/**
 * freee 取引インポート用の行を作る
 * 1日 × 税率ごとに「収入・決済済み（現金など）」の取引を1行ずつ作る。
 * 複数行を1取引にまとめる（複合）形式は使わず、1行1取引にして取り込みエラーの原因を減らす
 */
export function buildFreeeRows(daySummaries, settings) {
  const headers = [...FREEE_HEADERS_BASE, ...(settings.includeSegments ? FREEE_HEADERS_SEGMENT : []), ...FREEE_HEADERS_PAYMENT];
  const rows = [headers];
  const sorted = [...daySummaries].sort((a, b) => a.dayKey.localeCompare(b.dayKey));
  for (const day of sorted) {
    const date = slashDate(day.dayKey);
    const ymd = day.dayKey.replaceAll('-', '');
    for (const rate of [10, 8]) {
      const amount = day.byRate[rate] || 0;
      if (amount <= 0) continue;
      const taxName = rate === 8 ? settings.taxName8 : settings.taxName10;
      const rateLabel = rate === 8 ? '8%（軽減）' : '10%';
      const base = [
        '収入', // 収支区分
        `REGI-${ymd}-${rate}`, // 管理番号（freee 上でレジ由来の取引を探しやすくする）
        date, // 発生日
        '', // 決済期日
        '', // 取引先コード
        settings.partner, // 取引先
        settings.accountItem, // 勘定科目
        taxName, // 税区分
        amount, // 金額（税込）
        '', // 税計算区分（空欄 = freee の既定）
        '', // 税額（空欄 = freee が自動計算）
        `レジ売上 ${rateLabel}対象 ${day.countByRate[rate] || 0}件`, // 備考
        settings.item, // 品目
        '', // 部門
        '', // メモタグ
      ];
      const segments = settings.includeSegments ? ['', '', ''] : [];
      const payment = [date, settings.wallet, amount]; // 決済日・決済口座・決済金額（入れると決済済みになる）
      rows.push([...base, ...segments, ...payment]);
    }
  }
  return rows;
}

export function buildFreeeCsv(daySummaries, settings) {
  return toCsv(buildFreeeRows(daySummaries, settings));
}

/** 書き出しファイル名（期間入り） */
export function freeeFileName(dayKeys) {
  const sorted = [...dayKeys].sort();
  const from = sorted[0].replaceAll('-', '');
  const to = sorted[sorted.length - 1].replaceAll('-', '');
  return from === to ? `freee_torihiki_${from}.csv` : `freee_torihiki_${from}-${to}.csv`;
}

// ───────── 経費（2026-12-13 v1.6.0 追加） ─────────

/** 経費の書き出しに必要な設定が足りているか。足りない項目名の配列を返す（使っている種類・税率・払い方の分だけ確かめる） */
export function expenseMissingSettings(settings, expenses) {
  const missing = new Set();
  for (const e of expenses) {
    if (!accountFor(settings, e.kind)) missing.add(`勘定科目（${kindOf(e.kind).label}）`);
    if (!taxNameFor(settings, e.taxRate)) missing.add(`税区分（経費${e.taxRate}%）`);
    if (!walletFor(settings, e.method)) missing.add(`決済口座（${methodOf(e.method).label}）`);
  }
  return [...missing];
}

/**
 * 経費の freee 取引インポート用の行を作る
 * 1件の経費を「支出・決済済み」の取引1行にする（売上と同じ列・同じ取り込み手順）
 * 支払先は、freee に取引先として登録していない名前でも取り込めるよう、取引先ではなく備考に入れる
 */
export function buildExpenseFreeeRows(expenses, settings) {
  const headers = [...FREEE_HEADERS_BASE, ...(settings.includeSegments ? FREEE_HEADERS_SEGMENT : []), ...FREEE_HEADERS_PAYMENT];
  const rows = [headers];
  const sorted = [...expenses].sort((a, b) => a.dayKey.localeCompare(b.dayKey) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  for (const e of sorted) {
    const date = slashDate(e.dayKey);
    const memo = [kindOf(e.kind).label, e.memo, e.payee ? `（${e.payee}）` : ''].filter(Boolean).join(' ');
    const base = [
      '支出', // 収支区分
      `KEIHI-${e.dayKey.replaceAll('-', '')}-${e.id.slice(0, 8)}`, // 管理番号（freee 上でアプリ由来の経費を探しやすくする）
      date, // 発生日
      '', // 決済期日
      '', // 取引先コード
      '', // 取引先
      accountFor(settings, e.kind), // 勘定科目
      taxNameFor(settings, e.taxRate), // 税区分
      e.amount, // 金額（税込）
      '', // 税計算区分
      '', // 税額
      memo, // 備考
      '', // 品目
      '', // 部門
      '', // メモタグ
    ];
    const segments = settings.includeSegments ? ['', '', ''] : [];
    const payment = [date, walletFor(settings, e.method), e.amount];
    rows.push([...base, ...segments, ...payment]);
  }
  return rows;
}

/** 経費の書き出しファイル名（期間入り） */
export function expenseFileName(expenses) {
  const days = expenses.map((e) => e.dayKey).sort();
  const from = days[0].replaceAll('-', '');
  const to = days[days.length - 1].replaceAll('-', '');
  return from === to ? `freee_keihi_${from}.csv` : `freee_keihi_${from}-${to}.csv`;
}

/** 経費の一覧CSV（帳簿の控え・確認用） */
export function buildExpenseListCsv(expenses, settings) {
  // 2026-12-13 v1.7.0: レシートから読み取った登録番号（インボイス）の列を追加
  const rows = [['経費ID', '日付', '種類', '勘定科目', '内容', '支払先', '金額', '税率', '払い方', '決済口座', 'レシート写真', 'freee書き出し', '登録番号']];
  const sorted = [...expenses].sort((a, b) => a.dayKey.localeCompare(b.dayKey) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  for (const e of sorted) {
    rows.push([
      e.id,
      slashDate(e.dayKey),
      kindOf(e.kind).label,
      accountFor(settings, e.kind),
      e.memo || '',
      e.payee || '',
      e.amount,
      `${e.taxRate}%`,
      methodOf(e.method).label,
      walletFor(settings, e.method),
      (e.receipts || []).length ? `${e.receipts.length}枚` : '',
      e.exportedAt ? `${e.exportedAt}${e.editedAfterExport ? '（書き出し後に修正）' : ''}` : '',
      e.invoiceNo || '',
    ]);
  }
  return toCsv(rows);
}

/** 会計の明細CSV（帳簿の控え・確認用） */
export function buildDetailCsv(sales, events = []) {
  // 2026-12-13: 大カテゴリー・中カテゴリーの列を追加
  // 2026-12-13 v1.5.0: 売上入力モードの売上が分かるように「入力」の列を追加（お預かり・お釣りは空欄）。
  //                    後から過去の日付で入力した売上もあるので、日付順→記録順に並べる
  // 2026-12-15 v1.8.0: イベントの列を追加／2026-12-20 v1.11.0: ネットの列を追加
  // 2026-12-20 v1.11.1: 店舗・イベント・ネットのどれかを「販売先」の列に出す
  const rows = [['会計ID', '日付', '時刻', '品名', '大カテゴリー', '中カテゴリー', '単価', '数量', '小計', '税率', '会計合計', 'お預かり', 'お釣り', '入力', '販売先', 'イベント', 'ネット']];
  const sorted = [...sales].sort((a, b) => a.dayKey.localeCompare(b.dayKey) || a.createdAt.localeCompare(b.createdAt));
  for (const sale of sorted) {
    sale.lines.forEach((line, i) => {
      rows.push([
        sale.id,
        slashDate(sale.dayKey),
        sale.time,
        line.name,
        line.majorName || '',
        line.minorName || '',
        line.unitPrice,
        line.quantity,
        line.unitPrice * line.quantity,
        `${line.taxRate}%`,
        // 会計単位の金額は1行目だけに入れ、合計を取ったときに二重計上されないようにする
        i === 0 ? sale.total : '',
        i === 0 && sale.mode !== 'entry' ? sale.received : '',
        i === 0 && sale.mode !== 'entry' ? sale.change : '',
        sale.mode === 'entry' ? `売上入力${sale.enteredDay ? `（${slashDate(sale.enteredDay)}に入力）` : ''}` : 'レジ',
        { event: 'イベント', net: 'ネット' }[saleKind(events, sale.event)] || '店舗',
        saleKind(events, sale.event) === 'event' ? eventName(events, sale.event) : '',
        saleKind(events, sale.event) === 'net' ? eventName(events, sale.event) : '',
      ]);
    });
  }
  return toCsv(rows);
}

/** バックアップ（JSON） */
// 2026-12-13 v1.6.0: 経費（写真は除く）も入れる
export function buildBackup({ sales, exports, settings, presets, categories = [], expenses = [], events = [] }) {
  return JSON.stringify(
    {
      app: 'regi-app',
      format: 1,
      createdAt: `${jstTimestamp()} JST`,
      sales,
      exports,
      settings,
      presets,
      categories,
      expenses,
      events, // 2026-12-15 v1.8.0
    },
    null,
    2,
  );
}

/** バックアップの中身を検証して返す。形式が違えば例外を投げる */
export function parseBackup(text) {
  const data = JSON.parse(text);
  if (data?.app !== 'regi-app' || !Array.isArray(data.sales)) {
    throw new Error('このアプリのバックアップファイルではありません');
  }
  for (const s of data.sales) {
    const ok = typeof s.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.dayKey) && Number.isInteger(s.total) && Array.isArray(s.lines);
    if (!ok) throw new Error('バックアップ内の会計データの形式が正しくありません');
  }
  return {
    sales: data.sales,
    exports: Array.isArray(data.exports) ? data.exports : [],
    settings: data.settings && typeof data.settings === 'object' ? data.settings : null,
    presets: Array.isArray(data.presets) ? data.presets : null,
    categories: Array.isArray(data.categories) ? data.categories : null,
    expenses: Array.isArray(data.expenses) ? data.expenses.filter(isValidExpense) : [],
    // 2026-12-20 v1.11.3: イベント・ネットの一覧も読み込む（これまでは書き出していたのに、読み込むときに落ちていて復元されなかった）
    events: Array.isArray(data.events) ? data.events : null,
  };
}
