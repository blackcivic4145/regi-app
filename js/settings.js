// 設定とよく使う商品（プリセット）の保存
// 理由: freee に取り込むときの勘定科目・税区分・口座の名前は、freee 側の表記と完全に一致させる必要がある。
//       事業所ごとに違う可能性があるので、決め打ちせず画面から変更できるようにする
// 変更日: 2026-12-13（v1.6.0: 経費の書き出し設定を追加）

const SETTINGS_KEY = 'regi.settings';
const PRESETS_KEY = 'regi.presets';

export const DEFAULT_SETTINGS = Object.freeze({
  accountItem: '売上高',
  taxName10: '課税売上10%',
  taxName8: '課税売上8%（軽）',
  wallet: '現金',
  partner: '',
  item: '',
  // freee のサンプルにあるセグメント列を出力するか（取り込みエラーになる場合はオフにする）
  includeSegments: true,
  // 経費の書き出し（2026-12-13 v1.6.0 追加）
  // 理由: 経費も freee の「取引データのインポート」で「支出」として取り込むため。
  //       種類ごとの勘定科目・税率ごとの税区分・払い方ごとの決済口座を、freee の表記に合わせて変えられるようにする
  //       （PayPay・メルペイは個人のアカウントで払う扱いにするので、初期値は freee の「プライベート資金」）
  expAccountPurchase: '仕入高',
  expAccountTravel: '旅費交通費',
  expAccountTool: '消耗品費',
  expAccountOther: '雑費',
  expTax10: '課対仕入10%',
  expTax8: '課対仕入8%（軽）',
  expWalletCash: '現金',
  expWalletPaypay: 'プライベート資金',
  expWalletMerpay: 'プライベート資金',
});

export function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...DEFAULT_SETTINGS, ...saved };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

/** よく使う商品: [{ id, name, price, taxRate }] */
export function loadPresets() {
  try {
    const list = JSON.parse(localStorage.getItem(PRESETS_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function savePresets(presets) {
  localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
}

// ───────── 使い方のモード（2026-12-13 v1.5.0 追加） ─────────
// 理由: レジとして使う（お預かり・お釣りを計算する）ほかに、売上だけを記録したい場面があるため。
//       端末ごとの設定にする（iPad はレジ、iPhone は売上入力、のように使い分けられるように。iCloud 同期の対象外）
const MODE_KEY = 'regi.mode';

/** 'register'（レジ）または 'entry'（売上入力） */
export function loadMode() {
  return localStorage.getItem(MODE_KEY) === 'entry' ? 'entry' : 'register';
}

export function saveMode(mode) {
  localStorage.setItem(MODE_KEY, mode === 'entry' ? 'entry' : 'register');
}
