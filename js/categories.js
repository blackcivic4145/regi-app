// カテゴリー（大カテゴリー・中カテゴリー）の保存と集計
// 理由: 商品ごとに大・中カテゴリーを付け、期間を指定して「どのカテゴリーがどれだけ売れたか」を
//       円グラフで見られるようにするため。
//       会計明細にはカテゴリーのIDと「その時点の名前」を両方残し、あとでカテゴリーの名前を変えたり
//       削除したりしても、過去の売上が読めなくならないようにしている
// 変更日: 2026-12-13

import { newId } from './util.js';

const CATEGORIES_KEY = 'regi.categories';

export const UNCATEGORIZED_LABEL = '未分類';
export const NO_MINOR_LABEL = '（中カテゴリーなし）';
export const OTHER_LABEL = 'その他';
/** グラフで1つずつ色を付けて表示する上限。これを超えた分は「その他」にまとめる（円グラフが読みにくくなるため） */
export const MAX_SLICES = 6;
/** 色の数（並び順で固定して割り当てる。順位で塗り替えない） */
export const PALETTE_SIZE = 8;

/** [{ id, name, children: [{ id, name }] }] */
export function loadCategories() {
  try {
    const list = JSON.parse(localStorage.getItem(CATEGORIES_KEY) || '[]');
    if (!Array.isArray(list)) return [];
    return list
      .filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string')
      .map((m) => ({ id: m.id, name: m.name, children: Array.isArray(m.children) ? m.children.filter((c) => c && c.id && c.name) : [] }));
  } catch {
    return [];
  }
}

export function saveCategories(list) {
  localStorage.setItem(CATEGORIES_KEY, JSON.stringify(list));
}

export function makeMajor(name) {
  return { id: newId(), name, children: [] };
}

export function makeMinor(name) {
  return { id: newId(), name };
}

/**
 * カテゴリーIDから、明細に保存する形（IDと名前）を作る
 * 見つからないIDは「未分類」扱いにする（削除済みのカテゴリーをよく使う商品が参照していた場合など）
 */
export function resolveCategory(categories, majorId, minorId) {
  const major = categories.find((m) => m.id === majorId);
  if (!major) return { majorId: '', majorName: '', minorId: '', minorName: '' };
  const minor = major.children.find((c) => c.id === minorId);
  return {
    majorId: major.id,
    majorName: major.name,
    minorId: minor ? minor.id : '',
    minorName: minor ? minor.name : '',
  };
}

/** 画面表示用の「飲み物 › コーヒー」形式。未設定なら空文字 */
export function categoryLabel(line) {
  if (!line.majorId && !line.majorName) return '';
  return line.minorName ? `${line.majorName} › ${line.minorName}` : line.majorName;
}

/**
 * 期間内の売上をカテゴリー別に集計する（金額は税込の明細小計）
 * @returns {{ total, saleCount, majors: Array<{key, label, value, settingsIndex, minors: Array<{key,label,value,settingsIndex}>, items: Array<{label,value,quantity}>}>}}
 */
export function aggregateByCategory(sales, fromKey, toKey, categories) {
  const majorIndex = new Map(categories.map((m, i) => [m.id, i]));
  const minorIndex = new Map();
  for (const m of categories) m.children.forEach((c, i) => minorIndex.set(c.id, i));
  const currentName = new Map();
  for (const m of categories) {
    currentName.set(m.id, m.name);
    for (const c of m.children) currentName.set(c.id, c.name);
  }

  const majors = new Map();
  let total = 0;
  let saleCount = 0;
  for (const sale of sales) {
    if (sale.dayKey < fromKey || sale.dayKey > toKey) continue;
    saleCount += 1;
    for (const line of sale.lines) {
      const value = line.unitPrice * line.quantity;
      total += value;
      const mKey = line.majorId || '';
      let major = majors.get(mKey);
      if (!major) {
        major = {
          key: mKey,
          label: mKey ? currentName.get(mKey) || line.majorName || UNCATEGORIZED_LABEL : UNCATEGORIZED_LABEL,
          value: 0,
          settingsIndex: mKey && majorIndex.has(mKey) ? majorIndex.get(mKey) : -1,
          minorMap: new Map(),
          itemMap: new Map(),
        };
        majors.set(mKey, major);
      }
      major.value += value;

      const nKey = line.minorId || '';
      let minor = major.minorMap.get(nKey);
      if (!minor) {
        minor = {
          key: nKey,
          label: nKey ? currentName.get(nKey) || line.minorName || NO_MINOR_LABEL : NO_MINOR_LABEL,
          value: 0,
          settingsIndex: nKey && minorIndex.has(nKey) ? minorIndex.get(nKey) : -1,
        };
        major.minorMap.set(nKey, minor);
      }
      minor.value += value;

      const item = major.itemMap.get(line.name) || { label: line.name, value: 0, quantity: 0 };
      item.value += value;
      item.quantity += line.quantity;
      major.itemMap.set(line.name, item);
    }
  }

  return {
    total,
    saleCount,
    majors: [...majors.values()].map((m) => ({
      key: m.key,
      label: m.label,
      value: m.value,
      settingsIndex: m.settingsIndex,
      minors: [...m.minorMap.values()],
      items: [...m.itemMap.values()].sort((a, b) => b.value - a.value),
    })),
  };
}

/**
 * 円グラフ用の切れ目（スライス）を作る
 * - 色はカテゴリーの「設定画面での並び順」で決める（売上の順位で色が変わらないように）
 * - 色を付けるのは並び順が8番目まで、かつ金額の大きい6つまで。残りは「その他」にまとめる
 * - 未分類（中カテゴリーなし）は灰色で最後に置く
 * @param entries [{key, label, value, settingsIndex}]  settingsIndex=-1 は設定にない（未分類・削除済み）
 * @param noneKey 未分類を表すキー（大カテゴリーでは ''、中カテゴリーでも ''）
 * @returns {{ slices: [{key, label, value, colorVar}], colorOf: Map<key, colorVar> }}
 */
export function buildSlices(entries, noneKey = '') {
  const positive = entries.filter((e) => e.value > 0);
  const none = positive.find((e) => e.key === noneKey);
  const colorable = positive.filter((e) => e.key !== noneKey && e.settingsIndex >= 0 && e.settingsIndex < PALETTE_SIZE);
  const shown = new Set([...colorable].sort((a, b) => b.value - a.value).slice(0, MAX_SLICES).map((e) => e.key));

  const slices = [];
  const colorOf = new Map();
  for (const e of [...colorable].sort((a, b) => a.settingsIndex - b.settingsIndex)) {
    if (!shown.has(e.key)) continue;
    const colorVar = `--series-${e.settingsIndex + 1}`;
    slices.push({ key: e.key, label: e.label, value: e.value, colorVar });
    colorOf.set(e.key, colorVar);
  }
  const folded = positive.filter((e) => e.key !== noneKey && !shown.has(e.key));
  if (folded.length) {
    slices.push({ key: '__other__', label: OTHER_LABEL, value: folded.reduce((s, e) => s + e.value, 0), colorVar: '--series-other' });
    for (const e of folded) colorOf.set(e.key, '--series-other');
  }
  if (none) {
    slices.push({ key: none.key, label: none.label, value: none.value, colorVar: '--series-none' });
    colorOf.set(none.key, '--series-none');
  }
  return { slices, colorOf };
}
