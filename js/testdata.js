// 100件のテストデータ（2026-12-20 v1.12.0 追加）
// 理由: 吉武さんの指示で、店舗・イベント・ネットの100件の売上テストを、実際のアプリの画面で見られるようにするため
//       （本番のデータに入れる。吉武さんから消す指示があるまで残す）
//
// 本番の売上・設定と見分けられるように
//   - 会計・イベント・ネット・よく使う商品・カテゴリーの ID の頭に 'test-' を付ける（あとでテストの分だけを消せる）
//   - 会計には test: true を付ける
//   - 商品名・イベント名・ネット名・カテゴリー名の頭に【テスト】を付ける（画面でひと目で分かる）
// 元のデータは tests/bulk-test-100.json（tests/test_bulk.py で作ったもの。「正しい数字」expected も入っている）

export const TEST_DATA_URL = './tests/bulk-test-100.json';
export const TEST_TAG = '【テスト】';

export const isTestId = (id) => typeof id === 'string' && id.startsWith('test-');
export const isTestSale = (s) => s?.test === true || isTestId(s?.id);

const tid = (id) => (id ? `test-${id}` : '');
const tname = (name) => (name ? `${TEST_TAG}${name}` : '');

/** tests/bulk-test-100.json を、本番に入れる形（ID・名前に印を付けたもの）に直す */
export function convertTestData(data) {
  if (!data || !Array.isArray(data.sales) || !data.expected) throw new Error('テストデータの形式が正しくありません');
  const sales = data.sales.map((s) => {
    const out = {
      ...s,
      id: tid(s.id),
      test: true,
      lines: s.lines.map((l) => ({
        ...l,
        name: tname(l.name),
        majorId: tid(l.majorId),
        majorName: tname(l.majorName),
        minorId: tid(l.minorId),
        minorName: tname(l.minorName),
      })),
    };
    if (s.event) out.event = { ...s.event, id: tid(s.event.id), name: tname(s.event.name) };
    return out;
  });
  const events = (data.events || []).map((e) => ({ ...e, id: tid(e.id), name: tname(e.name) }));
  const presets = (data.presets || []).map((p) => ({ ...p, id: tid(p.id), name: tname(p.name), majorId: tid(p.majorId), minorId: tid(p.minorId) }));
  const categories = (data.categories || []).map((m) => ({
    ...m,
    id: tid(m.id),
    name: tname(m.name),
    children: (m.children || []).map((c) => ({ ...c, id: tid(c.id), name: tname(c.name) })),
  }));
  return { sales, events, presets, categories, expected: data.expected };
}

/** 一覧（イベント・よく使う商品・カテゴリー）に、テストの分を足す（同じ ID はそのまま） */
export function mergeById(list, add) {
  const ids = new Set(list.map((x) => x.id));
  return [...list, ...add.filter((x) => !ids.has(x.id))];
}

/** 一覧からテストの分を除く */
export function withoutTest(list) {
  return list.filter((x) => !isTestId(x.id));
}
