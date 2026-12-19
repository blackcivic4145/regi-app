// イベント（2026-12-15 v1.8.0 追加）
// 理由: マルシェなどのイベントで売った分を、お店の売上と分けて、イベントごとに売上の合計と件数を見られるようにするため
//
// 持ち方
//   - イベントの一覧は端末に保存し、iCloud 同期がオンならほかの端末とそろえる（config-events）
//   - 「今どのイベントで売っているか」は端末ごとに保存する（iPhone と iPad で別々に選ぶ）
//   - 会計には、そのときのイベントの ID と名前を一緒に保存する（あとでイベントの名前を変えたり消したりしても読めるように）
//     会計のイベントを後から付け直したときは、付け直した時刻（eventAt）も持つ（同期で新しいほうを採用するため）
//
// 2026-12-20 v1.11.0: 「ネット」を追加
//   理由: minne・Creema などネットで売った分も、イベントと同じように分けて集計するため
//   イベントと同じ一覧に、種類（kind: 'net'）を付けて持つ。kind がないものはイベント（それより前の版のデータもそのまま読める）
//   会計に付ける項目（event）にも、ネットなら kind: 'net' を付ける

const EVENTS_KEY = 'regi.events';
const CURRENT_KEY = 'regi.event.current';

/** @returns {{ id: string, name: string, createdAt: string }[]} */
export function loadEvents() {
  try {
    const list = JSON.parse(localStorage.getItem(EVENTS_KEY) || '[]');
    return normalizeEvents(list) || [];
  } catch {
    return [];
  }
}

export function saveEvents(list) {
  localStorage.setItem(EVENTS_KEY, JSON.stringify(list));
}

/** 種類（'event' イベント／'net' ネット） */
export function kindOf(ev) {
  return ev?.kind === 'net' ? 'net' : 'event';
}

export const KIND_LABEL = { event: 'イベント', net: 'ネット' };

/** 使えない内容なら null（同期で届いた内容の確認にも使う） */
export function normalizeEvents(v) {
  if (!Array.isArray(v)) return null;
  return v
    .filter((e) => e && typeof e.id === 'string' && typeof e.name === 'string' && e.name.trim())
    .map((e) => ({ id: e.id, name: e.name, createdAt: typeof e.createdAt === 'string' ? e.createdAt : '', ...(e.kind === 'net' ? { kind: 'net' } : {}) }));
}

/** 会計に付いているイベント・ネットの種類（一覧にあれば一覧の種類、なければ会計に残っている種類） */
export function saleKind(events, ev) {
  if (!ev || !ev.id) return '';
  return kindOf(events.find((e) => e.id === ev.id) || ev);
}

/** 今選んでいるイベント { id, since: 選んだ日 } または null */
export function loadCurrentEvent() {
  try {
    const v = JSON.parse(localStorage.getItem(CURRENT_KEY) || 'null');
    return v && typeof v.id === 'string' ? { id: v.id, since: typeof v.since === 'string' ? v.since : '' } : null;
  } catch {
    return null;
  }
}

export function saveCurrentEvent(cur) {
  if (cur) localStorage.setItem(CURRENT_KEY, JSON.stringify(cur));
  else localStorage.removeItem(CURRENT_KEY);
}

/** 会計に付いているイベントの、今の名前（一覧から消したイベントは、会計に残っている名前） */
export function eventName(events, ev) {
  if (!ev || !ev.id) return '';
  return events.find((e) => e.id === ev.id)?.name || ev.name || '';
}

/**
 * イベントごとの売上の合計・件数
 * @returns {Map<string, { id, name, kind, removed, count, total, byRate, from, to, sales }>}
 *   removed: 一覧から消したイベント。並びは一覧の順（新しく作ったものが先）、そのあと一覧にないもの
 */
export function summarizeByEvent(sales, events) {
  const map = new Map();
  for (const ev of events) map.set(ev.id, { id: ev.id, name: ev.name, kind: kindOf(ev), removed: false, count: 0, total: 0, byRate: {}, from: '', to: '', sales: [] });
  for (const s of sales) {
    const id = s.event?.id;
    if (!id) continue;
    if (!map.has(id)) map.set(id, { id, name: s.event.name || '（名前なし）', kind: kindOf(s.event), removed: true, count: 0, total: 0, byRate: {}, from: '', to: '', sales: [] });
    const g = map.get(id);
    g.count++;
    g.total += s.total;
    for (const l of s.lines) g.byRate[l.taxRate] = (g.byRate[l.taxRate] || 0) + l.unitPrice * l.quantity;
    if (!g.from || s.dayKey < g.from) g.from = s.dayKey;
    if (!g.to || s.dayKey > g.to) g.to = s.dayKey;
    g.sales.push(s);
  }
  return map;
}

/**
 * 初めて同期するときのイベント一覧の合わせ方
 * iCloud の一覧に、この端末にしかないイベントを足す（ID で見分ける。同じ名前でも別のイベントとして残す）
 */
export function mergeEvents(local, remote) {
  const ids = new Set(remote.map((e) => e.id));
  return [...remote.map((e) => ({ ...e })), ...local.filter((e) => !ids.has(e.id)).map((e) => ({ ...e }))];
}

/** 新しく作ったものを先に並べる */
export function sortEvents(list) {
  return [...list].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}
