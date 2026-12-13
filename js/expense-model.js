// 経費の種類・払い方と、freee への書き出しに使う名前の対応（2026-12-13 v1.6.0 追加）
// 理由: 経費の入力画面・一覧・freee 用 CSV で同じ決まりを使うため、1か所にまとめる

/** 経費の種類（ボタンの順）。accountKey は設定（settings）の中の勘定科目の項目名 */
export const EXPENSE_KINDS = Object.freeze([
  { id: 'purchase', label: '仕入れ', sub: '部材費など', accountKey: 'expAccountPurchase' },
  { id: 'travel', label: '交通費', sub: '', accountKey: 'expAccountTravel' },
  { id: 'tool', label: '工具・備品', sub: '', accountKey: 'expAccountTool' },
  { id: 'other', label: 'その他', sub: '', accountKey: 'expAccountOther' },
]);

/** 払い方（ボタンの順）。walletKey は設定の中の決済口座の項目名 */
export const PAY_METHODS = Object.freeze([
  { id: 'cash', label: '現金', walletKey: 'expWalletCash' },
  { id: 'paypay', label: 'PayPay', walletKey: 'expWalletPaypay' },
  { id: 'merpay', label: 'メルペイ', walletKey: 'expWalletMerpay' },
]);

/** 工具・備品で、この金額（税込）以上なら固定資産として扱う場合があることを知らせる */
export const ASSET_NOTICE_AMOUNT = 100000;

export const kindOf = (id) => EXPENSE_KINDS.find((k) => k.id === id) || EXPENSE_KINDS[EXPENSE_KINDS.length - 1];
export const methodOf = (id) => PAY_METHODS.find((m) => m.id === id) || PAY_METHODS[0];
export const accountFor = (settings, kind) => String(settings[kindOf(kind).accountKey] ?? '').trim();
export const walletFor = (settings, method) => String(settings[methodOf(method).walletKey] ?? '').trim();
export const taxNameFor = (settings, rate) => String((rate === 8 ? settings.expTax8 : settings.expTax10) ?? '').trim();

/** 経費のデータとして正しい形か（同期・バックアップで届いたものを確かめる） */
export function isValidExpense(e) {
  return (
    e &&
    typeof e.id === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(e.dayKey) &&
    Number.isInteger(e.amount) &&
    e.amount > 0 &&
    (e.taxRate === 10 || e.taxRate === 8)
  );
}
