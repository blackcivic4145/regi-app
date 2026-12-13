// レシートの読み取り結果から、経費の各項目を判断する（2026-12-13 v1.7.0 追加）
// 理由: 文字読み取り（OCR）の結果は行ごとの文字の並びなので、どの行が日付・合計金額・店名・商品名かを
//       レシートのよくある書き方から判断して、経費の入力欄に自動で入れるため。
//       読み取りは間違いが多い（感熱紙・大きな装飾文字・半角カナなど）ので、1か所だけに頼らず、
//       合計の行・税率ごとの対象額・支払いの行など、複数の手がかりを突き合わせて決める。
//       画面や保存には触れない純粋な関数だけにして、テストしやすくしている。

/** 文字の正規化：全角英数→半角、半角カナ→全角、丸数字→数字（読み取りで ① のように出ることがある） */
function normalize(text) {
  let s = String(text || '').normalize('NFKC');
  // 日本語どうしの間の空白は読み取りで入ったもの（「合 計」→「合計」）
  s = s.replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
  // 円記号の読み違い（\ や Y）を ¥ にそろえる（数字の直前だけ）
  s = s.replace(/[\\￥]\s*(?=\d)/g, '¥');
  return s.trim();
}

const RE_PHONE = /(TEL|Tel|電話|☎)\s*[:;：]?\s*\d{2,4}\s*-\s*\d{2,4}\s*-\s*\d{3,4}|\d{2,4}-\d{2,4}-\d{3,4}/;
const RE_INVOICE = /T\s*(\d(?:\s*\d){12})/;
const RE_ADDRESS = /〒|丁目|番地|[都道府県].{0,6}[市区町村郡]|[市区町村].{0,8}\d+\s*-\s*\d+/;
const RE_PROMO = /[〜~]|まで|期間|エントリー|ポイント|抽選|キャンペーン|クーポン|有効期限|プレゼント|当選/;
const RE_HEADER_NOISE = /領収|レシート|お客様控|控え|売上票|公式|通販|オンライン|検索|http|www|\.com|\.jp|消費税|税抜価格|税込価格|軽減税率|印は|適用商品|表記|ありがとう|またのご来店|会員|ポイント/;
const RE_STOP_ITEMS = /小計|合計|合言|対象|象|税抜|税額|内消|税等|[0-9]\s*%\s*税|内税|内消費税|点数|お買上|買上|取扱|お預|預り|お釣|釣り|現金|クレジット|PayPay|メルペイ|支払|ご利用|金額/i;
const RE_TOTAL = /合計|合言|合言十/;
const RE_TOTAL_ALT = /買上金額|お買上げ?金額|お買上計|ご?利用金額|領収金額|お?支払(?:い)?金額|ご?請求額|取扱合計/;
const RE_CARD = /クレジット|VISA|Visa|MASTER|Master|JCB|AMEX|Amex|DINERS|カード|QUICPay|iD決済|交通系|Suica|PASMO|nimoca|SUGOCA|電子マネー/;
const RE_PAYPAY = /pay\s*pay|ペイペイ/i;
const RE_MERPAY = /メルペイ|merpay/i;
const RE_CASH = /お預|預り|現金/;
const RE_TRAVEL = /乗車券|切符|きっぷ|運賃|タクシー|乗車|新幹線|高速道路|ETC|駐車料|普通券/;

const WEEKDAYS = '日月火水木金土';

/**
 * 行の最後にある金額を読む（なければ null）
 * 例: 「やかんの麦茶 ¥129」→129、「743軽」→743、「(8%対象 ¥743)」→743、「¥13g」→null（読み違いの可能性が高いので使わない）
 */
export function lastAmount(text) {
  const s = normalize(text);
  // 円記号は「Y」「W」「V」「f」「ぞ」「ギ」などに読み違えられることがある
  // 3けた区切りの「,」は「.」に読み違えられることがある（円には小数がないので、後ろが3けたなら区切りとみなす）（2026-12-13）
  const re = /(¥|[YWVyvwfF*ャぞギ]{1,2}(?=\s*\d))?\s*(\d{1,3}(?:[,.]\d{3})+|\d{1,7})(?!\d)([^\s\d]{0,2})/g;
  let m;
  const found = [];
  while ((m = re.exec(s))) {
    const suffix = m[3] || '';
    // 数字のすぐ後ろが英字（「13g」など読み違いの可能性が高い）なら金額として使わない。外・内・軽・円・) などはよい
    if (suffix && /[A-Za-z]/.test(suffix) && !/^K/.test(suffix)) continue;
    // 数字の直前が文字や「-」（電話番号・番号の一部、読み違いの雑音）なら使わない（空白や ¥ ならよい）
    const digitsAt = m.index + m[0].indexOf(m[2]);
    const before = s[digitsAt - 1] || '';
    if (!m[1] && /[\p{L}\-:.@×]/u.test(before)) continue;
    const n = Number(m[2].replace(/[,.]/g, ''));
    if (Number.isFinite(n)) found.push({ value: n, hasYen: !!m[1], at: digitsAt });
  }
  if (!found.length) return null;
  // ¥ の付いた数字があれば、その中の最後を使う（行末の読み取りの雑音「1」などをつかまないため）
  const yen = found.filter((f) => f.hasYen);
  return yen.length ? yen[yen.length - 1] : found[found.length - 1];
}

function toKey(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function validDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1) return null;
  return t;
}

/** 読み違えやすい数字の組（形が似ている） */
const SIMILAR = new Set(['0-8', '0-9', '0-6', '1-7', '1-4', '3-8', '5-6', '6-8', '2-7', '5-8', '8-9']);
const similar = (a, b) => SIMILAR.has(`${Math.min(a, b)}-${Math.max(a, b)}`);

/**
 * 数字1か所を直した候補と、その「ありそうでなさ」（cost）
 * 「11」の「1」が1つ抜けて「1」と読まれる・形の似た数字と取り違える、がよくある間違い
 */
function oneDigitFixes(n, width) {
  const str = String(n).padStart(width, '0');
  const out = new Map([[n, 0]]);
  const put = (v, c) => {
    if (!out.has(v) || out.get(v) > c) out.set(v, c);
  };
  for (let i = 0; i < str.length; i++) {
    for (let k = 0; k <= 9; k++) {
      if (k === Number(str[i])) continue;
      put(Number(str.slice(0, i) + k + str.slice(i + 1)), similar(k, Number(str[i])) ? 0.5 : 1);
    }
  }
  if (n < 10) {
    put(10 + n, n === 1 ? 0.3 : 0.6); // 1 → 11 など（1が抜けた）
    put(Number(`${n}1`), 0.6);
  }
  if (n > 10 && String(n).includes('1')) put(Number(String(n).replace('1', '')), 0.6); // 11 → 1 など
  return out;
}

/** 曜日が合わないときに、読み違いを1か所だけ直した候補を作る（月・日のどれか1桁、または年±1）。cost の小さい順 */
function dateVariants(y, m, d) {
  const out = [];
  for (const [yy, yc] of [[y, 0], [y + 1, 0.5], [y - 1, 0.5]]) {
    for (const [mm, mc] of oneDigitFixes(m, 2)) {
      for (const [dd, dc] of oneDigitFixes(d, 2)) {
        const edits = (yy !== y) + (mm !== m) + (dd !== d);
        if (edits === 1) out.push({ y: yy, m: mm, d: dd, edits, cost: yc + mc + dc });
      }
    }
  }
  return out.sort((a, b) => a.cost - b.cost);
}

/** レシートの日付を探す（キャンペーン期間などの行は除く。曜日があれば日付と合っているか確かめる） */
export function findDate(lines, today) {
  const todayDate = new Date(`${today}T00:00:00Z`);
  const oldest = new Date(todayDate.getTime() - 400 * 86400000);
  const votes = new Map();
  const add = (key, w) => votes.set(key, (votes.get(key) || 0) + w);
  for (const raw of lines) {
    const s = normalize(raw);
    if (RE_PROMO.test(s)) continue;
    const re = /(20\d{2}|令和\s*\d{1,2}|R\s*\d{1,2})\s*[年\/.\-]\s*(\d{1,2})\s*[月\/.\-]\s*(\d{1,2})\s*日?\s*(?:[(（]\s*([日月火水木金土])\s*[)）])?/g;
    let mt;
    while ((mt = re.exec(s))) {
      let y = mt[1];
      y = /^(令和|R)/.test(y) ? 2018 + Number(y.replace(/\D/g, '')) : Number(y);
      const m = Number(mt[2]);
      const d = Number(mt[3]);
      const wd = mt[4] ? WEEKDAYS.indexOf(mt[4]) : -1;
      const ok = (yy, mm, dd) => {
        const t = validDate(yy, mm, dd);
        if (!t || t > todayDate || t < oldest) return false;
        return wd < 0 || t.getUTCDay() === wd;
      };
      if (ok(y, m, d)) {
        add(toKey(y, m, d), wd >= 0 ? 3 : 2);
        continue;
      }
      // 曜日が合わない・未来の日付などは、読み違いを1か所だけ直した候補を試す（曜日が書いてあるときだけ）。
      // 候補が複数あるときは重みを分け、ほかの行（お取扱日など）や、ほかの読み取り結果との多数決で決める
      if (wd >= 0) {
        // 同じくらいありそうな直し方が複数あれば、新しい日付を選ぶ（経費のレシートは最近のものが多いため）
        const fixes = dateVariants(y, m, d)
          .filter((v) => ok(v.y, v.m, v.d))
          .sort((a, b) => a.cost - b.cost || toKey(b.y, b.m, b.d).localeCompare(toKey(a.y, a.m, a.d)));
        if (fixes.length) add(toKey(fixes[0].y, fixes[0].m, fixes[0].d), 1);
      }
    }
  }
  let best = null;
  for (const [key, w] of votes) if (!best || w > best.w) best = { key, w };
  return best ? best.key : '';
}

/** findDate と同じ探し方で、見つけた日付の確かさ（重みの合計）も返す */
function findDateScored(lines, today) {
  const key = findDate(lines, today);
  if (!key) return { key: '', w: 0 };
  let w = 0;
  for (const t of lines) if (findDate([t], today) === key && !RE_PROMO.test(normalize(t))) w += 1;
  return { key, w: Math.max(w, 0.5) };
}

/**
 * 1行を読み取りの雑音を除いた形にする
 * 写真の切り出しに残った背景（机など）の模様が、行の左右の端で1〜2文字の文字として読まれることがあるので外す。
 * 語の位置（bbox）が分かるときは、画像の左右の端にある語を外す
 */
function cleanLine(line, imageWidth) {
  const words = Array.isArray(line.words) ? line.words : null;
  let text = (line.text || '').trim();
  if (words && words.length > 1) {
    const atLeftEdge = (w) => imageWidth && w.bbox && (w.bbox.x0 < imageWidth * 0.02 || (w.bbox.x1 < imageWidth * 0.06 && w.conf < 85));
    const atRightEdge = (w) => imageWidth && w.bbox && (w.bbox.x1 > imageWidth * 0.98 || (w.bbox.x0 > imageWidth * 0.94 && w.conf < 85));
    const weak = (w, limit) => w.conf < limit && normalize(w.text).length <= 2;
    // 行の始めと終わりの、端にある語や自信の低い1〜2文字の語を外す（行の文字そのものから外し、語の間に空白を足さない）
    let i = 0;
    while (i < words.length - 1 && (atLeftEdge(words[i]) || weak(words[i], 60)) && text.startsWith(words[i].text)) {
      text = text.slice(words[i].text.length).trim();
      i++;
    }
    let j = words.length - 1;
    while (j > i && (atRightEdge(words[j]) || (weak(words[j], 50) && !/\d/.test(words[j].text))) && text.endsWith(words[j].text)) {
      text = text.slice(0, -words[j].text.length).trim();
      j--;
    }
  }
  let s = normalize(text);
  // 行頭の、記号や1〜2文字だけのかたまり（例:「だ 井堀店」「| 小計」）を外す
  s = s.replace(/^(?:[|｜'"`、。・,.:;!_\-—()（）[\]【】<>]+\s*)+/, '');
  // 語の位置が分からないときは、1文字だけのかたまり（数字・¥ 以外）に限って外す（「ビス 3.5×25」の「ビス」などを消さないため）
  s = s.replace(/^\S\s+(?=\S{2,})/, (m0) => (/^[\d¥(]/.test(m0) ? m0 : ''));
  return s.replace(/\s{2,}/g, '  ').trim();
}

/**
 * 読み取った行から経費の項目を判断する
 * @param lines [{ text, conf?, words?: [{ text, conf }] }]
 * @param opts { today: 'YYYY-MM-DD', imageWidth: 読み取った画像の幅（語の位置で端の雑音を外すため） }
 * @returns { date, amount, store, items, memo, rate, method, invoiceNo, kind, warnings, roles }
 */
export function parseReceipt(lines, { today, imageWidth } = {}) {
  const rows = lines.map((l) => (typeof l === 'string' ? { text: l } : l)).map((l) => ({ raw: l.text || '', text: cleanLine(l, imageWidth), conf: l.conf ?? 100 }));
  const texts = rows.map((r) => r.text);
  const roles = rows.map(() => '');
  const warnings = [];

  // ── 日付 ──
  const dateFound = findDateScored(texts, today || new Date().toISOString().slice(0, 10));
  const date = dateFound.key;
  const dateIdx = texts.findIndex((t) => date && findDate([t], today || '2999-12-31') === date && !RE_PROMO.test(t));
  if (dateIdx >= 0) roles[dateIdx] = 'date';

  // ── 金額の手がかりを集める ──
  const cands = []; // { value, weight, source }
  const byRate = { 8: 0, 10: 0 };
  const taxByRate = { 8: 0, 10: 0 };
  let innerTax = false;
  let outerTax = false;
  let deposit = null;
  let change = null;
  let payAmount = null;
  const method = { paypay: false, merpay: false, card: false, cash: false };
  for (let i = 0; i < rows.length; i++) {
    const t = texts[i];
    const compact = t.replace(/\s/g, '');
    const amt = lastAmount(t);
    if (/内消費税|内税|\(内/.test(compact)) innerTax = true;
    if (/税抜|外税|[0-9]外$/.test(compact)) outerTax = true;
    if (RE_PAYPAY.test(t)) method.paypay = true;
    if (RE_MERPAY.test(t)) method.merpay = true;
    if (RE_CARD.test(t)) method.card = true;
    if (RE_CASH.test(t)) method.cash = true;
    if (!amt) continue;
    // 税率は、金額より前の見出しの部分にある「10」「8」で判断する（「%」が「K」「〆」などに読まれても分かるように）
    const label = normalize(t.slice(0, amt.at)).replace(/\s/g, '').replace(/[1Il][O0o]/g, '10');
    const rateM = /対|象|抜|税|額/.test(label) ? label.match(/(10)|(8)/) : null;
    const rateKey = rateM ? (rateM[1] ? 10 : 8) : null;
    if (RE_TOTAL.test(compact) && !/小計|点数|取扱/.test(compact)) {
      cands.push({ value: amt.value, weight: 3, source: '合計' });
      roles[i] = roles[i] || 'total';
    } else if (RE_TOTAL_ALT.test(compact)) {
      cands.push({ value: amt.value, weight: 2, source: '支払金額' });
      roles[i] = roles[i] || 'total';
    } else if (rateKey && /対|象|抜/.test(label)) {
      // 「税抜8%対象」「10%税抜対象額」「(8%対象」など（「象」が読み違えられても「対」「抜」で分かるように）
      byRate[rateKey] += amt.value;
      roles[i] = 'tax';
    } else if (rateKey && /税|額/.test(label)) {
      taxByRate[rateKey] += amt.value;
      roles[i] = 'tax';
    } else if (/預/.test(compact)) {
      deposit = amt.value;
      roles[i] = 'pay';
    } else if (/釣/.test(compact)) {
      change = amt.value;
      roles[i] = 'pay';
    } else if ((RE_PAYPAY.test(t) || RE_MERPAY.test(t)) && amt.hasYen) {
      payAmount = amt.value;
      roles[i] = 'pay';
    }
  }
  // 税率ごとの対象額から合計を計算する（外税なら 対象額＋税額、内税なら 対象額）
  const targetSum = byRate[8] + byRate[10];
  if (targetSum > 0) {
    const tax = taxByRate[8] + taxByRate[10];
    if (innerTax && !outerTax) cands.push({ value: targetSum, weight: 2, source: '対象額' });
    else if (tax > 0) cands.push({ value: targetSum + tax, weight: 2, source: '対象額＋税' });
  }
  if (payAmount) cands.push({ value: payAmount, weight: 1, source: '支払い' });
  if (deposit != null && change != null && deposit >= change) cands.push({ value: deposit - change, weight: 1, source: '預り−釣り' });

  const score = new Map();
  for (const c of cands) if (c.value > 0 && c.value <= 9999999) score.set(c.value, (score.get(c.value) || 0) + c.weight);
  let amount = 0;
  for (const [v, w] of score) if (!amount || w > score.get(amount) || (w === score.get(amount) && v > amount)) amount = v;
  const amountScore = amount ? score.get(amount) : 0;
  if (!amount) warnings.push('合計金額を読み取れませんでした。金額を入れてください。');
  else if (score.size > 1) warnings.push('レシートの中に違う金額の候補がありました。金額を確かめてください。');

  // ── 税率 ──
  let rate = null;
  if (byRate[8] > 0 && byRate[10] > 0) {
    rate = byRate[8] >= byRate[10] ? 8 : 10;
    warnings.push(`8%と10%の商品が混ざっています（8%対象 ¥${byRate[8].toLocaleString('ja-JP')}・10%対象 ¥${byRate[10].toLocaleString('ja-JP')}）。分けて登録してください。`);
  } else if (byRate[8] > 0 || taxByRate[8] > 0) rate = 8;
  else if (byRate[10] > 0 || taxByRate[10] > 0) rate = 10;

  // ── 払い方 ──
  let pay = null;
  if (method.paypay) pay = 'paypay';
  else if (method.merpay) pay = 'merpay';
  else if (method.card) {
    pay = null;
    warnings.push('クレジットカードなどで払ったレシートのようです。払い方を確かめてください（カードをfreeeに連携している場合は、二重にならないよう注意してください）。');
  } else if (method.cash) pay = 'cash';

  // ── 登録番号（インボイス） ──
  let invoiceNo = '';
  for (const t of texts) {
    const m = t.replace(/[\s:;：]/g, '').match(/T(\d{13})(?!\d)/);
    if (m) {
      invoiceNo = `T${m[1]}`;
      break;
    }
  }

  // ── 店名（日付・商品より上の行から） ──
  const firstYen = texts.findIndex((t) => lastAmount(t)?.hasYen);
  const headerEnd = Math.min(dateIdx >= 0 && dateIdx <= 15 ? dateIdx : firstYen >= 0 ? firstYen : 10, rows.length);
  const header = [];
  for (let i = 0; i < headerEnd; i++) {
    let t = texts[i].replace(RE_PHONE, '').replace(/登録番号.*$/, '').replace(/T\s*\d[\d\s]{11,}/, '').trim();
    t = t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})）]+$/gu, '').trim();
    if (!t || RE_HEADER_NOISE.test(t) || RE_ADDRESS.test(t) || RE_PROMO.test(t)) continue;
    const letters = (t.match(/[\p{L}]/gu) || []).length;
    if (letters < 2) continue;
    // 日本語の中に英小文字が混ざる・小さいかなが2つ以上・「一一」など、読み違いらしい並びは店名にしない
    if (/[^\x00-\x7F][a-z]|[a-z][^\x00-\x7F]/.test(t) || (t.match(/[ぁぃぅぇぉゃゅょっァィゥェォャュョッ]/g) || []).length >= 2 || /一一|ーー/.test(t)) continue;
    // 「店」は「底」と読み違えられることがあるので、ここで直す
    t = t.replace(/底$/, '店');
    let s = 0;
    if (/店$/.test(t)) s += 3;
    if (/株式会社|商店|ストア|センター|マート|薬局|スーパー|ホームセンター|商会|工業|電機/.test(t)) s += 2;
    if (/^[A-Z][A-Z0-9&'.\- ]{3,}$/.test(t)) s += 1;
    if (/^[\p{Script=Katakana}ー・ ]{3,}$/u.test(t)) s += 1;
    if (rows[i].conf < 50) s -= 2;
    header.push({ i, t, s });
  }
  let store = '';
  const branch = header.find((h) => /店$/.test(h.t));
  if (branch) {
    store = branch.t;
    roles[branch.i] = 'store';
    if (branch.t.length <= 10) {
      // 「井堀店」のように支店名だけなら、その上のブランド名（ロゴの文字）を前に付ける
      const brand = header.filter((h) => h.i < branch.i && !/店$/.test(h.t) && h.s >= 1).pop();
      if (brand) {
        store = `${brand.t} ${branch.t}`;
        roles[brand.i] = 'store';
      }
    }
  } else {
    const best = header.filter((h) => h.s >= 1).sort((a, b) => b.s - a.s || a.i - b.i)[0];
    if (best) {
      store = best.t;
      roles[best.i] = 'store';
    }
  }

  // ── 商品名（日付の下から、小計・合計などの手前まで） ──
  const start = Math.max(dateIdx + 1, headerEnd);
  const items = [];
  for (let i = start; i < rows.length; i++) {
    const t = texts[i];
    const compact = t.replace(/\s/g, '');
    if (RE_STOP_ITEMS.test(compact)) {
      if (items.length) break;
      continue;
    }
    if (/^[(（]?\d*@|[x×]\d+.?$|No\.?\d|^No|責|レジ|値引|割引|クーポン|登録番号|店コ|内消|消費|税等|税額/.test(compact) || RE_PHONE.test(t)) continue;
    const amt = lastAmount(t);
    if (!amt || amt.value < 10) continue;
    // 商品名は、金額より前の部分（金額の前の円記号や、その読み違いの文字も外す）
    let name = t.slice(0, amt.at).replace(/[¥YWVyvwfF*ャぞギ\\]{0,2}\s*$/, '');
    name = name.replace(/^\d{3,}\s*[*※]?\s*/, '').replace(/^[*※]\s*/, '');
    // 先頭の1〜2文字だけの雑音（「8 リチウム…」「x やかん…」）や、英字の前にくっついた1文字（「闘LED…」）を外す
    name = name.replace(/^\S{1,2}\s+(?=[^\x00-\x7F])/, '').replace(/^[\p{Script=Han}\p{Script=Hiragana}](?=[A-Z]{2})/u, '');
    name = name.replace(/\s*[(（][^)）]{0,3}$/, '').replace(/[*※\s]+$/, '').trim();
    if ((name.match(/[\p{L}]/gu) || []).length < 2) continue;
    items.push({ name, price: amt.value });
    roles[i] = 'item';
  }
  const names = items.map((x) => x.name);
  const memo = names.length > 2 ? `${names.slice(0, 2).join('・')} 他${names.length - 2}点` : names.join('・');

  const kind = RE_TRAVEL.test(texts.join('\n')) ? 'travel' : null;

  const quality = { date: dateFound.w, amount: amountScore, store: store ? 1 : 0 };
  return { date, amount, store, items, memo, rate, method: pay, invoiceNo, kind, warnings, roles, texts, quality };
}

/**
 * 同じレシートを違う前処理で読んだ結果をまとめる（項目ごとに、よく出た値を選ぶ）
 * 理由: 読み取りは前処理によって間違え方が変わるので、2つ以上の結果を突き合わせると間違いが減る
 */
export function mergeParsed(results) {
  if (results.length === 1) return results[0];
  // 値ごとに「出た回数＋その結果の中での確かさ」を足して、いちばん大きいものを選ぶ
  const pick = (key) => {
    const count = new Map();
    for (const r of results) {
      const v = r[key];
      if (v === '' || v == null || v === 0) continue;
      count.set(v, (count.get(v) || 0) + 1 + (r.quality?.[key] || 0));
    }
    let best = null;
    for (const [v, c] of count) if (best == null || c > count.get(best)) best = v;
    return best;
  };
  const base = results.reduce((a, b) => ((b.items.length > a.items.length || (b.items.length === a.items.length && b.texts.length > a.texts.length)) ? b : a));
  const merged = { ...base };
  for (const key of ['date', 'amount', 'rate', 'method', 'invoiceNo', 'kind']) {
    const v = pick(key);
    merged[key] = v ?? base[key];
  }
  // 店名は読み違いで少しずつ違うので、支店名（「○○店」の部分）で多数決し、その中でブランド名付きのものを選ぶ
  const branchOf = (st) => (st.match(/(\S+店)$/) || [, ''])[1];
  const stores = results.map((r) => r.store).filter(Boolean);
  if (stores.length) {
    const cnt = new Map();
    for (const st of stores) cnt.set(branchOf(st) || st, (cnt.get(branchOf(st) || st) || 0) + 1);
    let bestBranch = null;
    for (const [b, c] of cnt) if (bestBranch == null || c > cnt.get(bestBranch)) bestBranch = b;
    const same = stores.filter((st) => (branchOf(st) || st) === bestBranch);
    merged.store = same.sort((a, b) => (b.includes(' ') - a.includes(' ')) || (same.filter((x) => x === b).length - same.filter((x) => x === a).length))[0];
  }
  // 内容（商品名）は、読み取りの雑音（記号や半端な英字）が少ないほうを選ぶ
  const noise = (m) => (m.match(/[|`'"\\*@#$%^&_=<>{}~?〉〈]|(?:^|[^A-Za-z])[A-Za-z](?![A-Za-z])/g) || []).length;
  const withMemo = results.filter((r) => r.memo);
  if (withMemo.length) {
    const best = withMemo.sort((a, b) => noise(a.memo) - noise(b.memo) || b.items.length - a.items.length)[0];
    merged.memo = best.memo;
    merged.items = best.items;
  }
  merged.warnings = [...new Set(results.flatMap((r) => r.warnings))].filter((w) => !(merged.amount && w.startsWith('合計金額を読み取れません')));
  return merged;
}
