// 円グラフ（ドーナツ型）の描画
// 理由: 外部ライブラリを使わずに、カテゴリー別の売上比率を SVG で描く。
//       スライスの間に背景色の細いすき間を入れて境目を見やすくし、比率（%）は輪の外側に背景と同じ文字色で表示する。
//       中央には合計、またはタップしたスライスの名前・金額・比率を出す（指で触って確かめられるように）
// 変更日: 2026-12-13

import { escapeHtml, yen } from './util.js';

const SIZE = 320;
const C = SIZE / 2;
const R_OUT = 112;
const R_IN = 70;
const LABEL_R = 134;
const MIN_LABEL_SHARE = 0.05; // 5%未満のスライスには比率を書かない（重なり防止）

function polar(r, angle) {
  // angle: 0 = 真上、時計回り（ラジアン）
  return [C + r * Math.sin(angle), C - r * Math.cos(angle)];
}

function arcPath(a0, a1, offset = 0) {
  // 選択中のスライスは少し外側にずらす
  const mid = (a0 + a1) / 2;
  const dx = offset * Math.sin(mid);
  const dy = -offset * Math.cos(mid);
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = polar(R_OUT, a0);
  const [x1, y1] = polar(R_OUT, a1);
  const [x2, y2] = polar(R_IN, a1);
  const [x3, y3] = polar(R_IN, a0);
  const f = (n) => n.toFixed(2);
  return `M${f(x0 + dx)},${f(y0 + dy)} A${R_OUT},${R_OUT} 0 ${large} 1 ${f(x1 + dx)},${f(y1 + dy)} L${f(x2 + dx)},${f(y2 + dy)} A${R_IN},${R_IN} 0 ${large} 0 ${f(x3 + dx)},${f(y3 + dy)} Z`;
}

export function percent(value, total) {
  if (!total) return '0%';
  return `${((value / total) * 100).toFixed(1)}%`;
}

/**
 * @param slices [{key, label, value, colorVar}]
 * @param opts { selectedKey, centerTitle, ariaLabel }
 */
export function donutSvg(slices, { selectedKey = null, centerTitle = '合計', ariaLabel = '円グラフ' } = {}) {
  const total = slices.reduce((s, x) => s + x.value, 0);
  if (!total) {
    return `<div class="chart-empty">この期間の売上はありません</div>`;
  }
  const selected = slices.find((s) => s.key === selectedKey);
  let angle = 0;
  const parts = [];
  const labels = [];
  for (const s of slices) {
    const share = s.value / total;
    const a0 = angle;
    const a1 = angle + share * Math.PI * 2;
    angle = a1;
    const isSel = selected && s.key === selected.key;
    const common = `class="slice${isSel ? ' selected' : ''}" data-key="${escapeHtml(s.key)}" style="fill: var(${s.colorVar})" tabindex="0" role="button" aria-label="${escapeHtml(s.label)} ${yen(s.value)} ${percent(s.value, total)}"`;
    if (share >= 0.9999) {
      // 1つで100%のときは円弧が描けないので、2つの半円で輪を描く
      parts.push(`<path ${common} d="${arcPath(0, Math.PI)} ${arcPath(Math.PI, Math.PI * 2)}"><title>${escapeHtml(s.label)} ${yen(s.value)}</title></path>`);
    } else {
      parts.push(`<path ${common} d="${arcPath(a0, a1, isSel ? 6 : 0)}"><title>${escapeHtml(s.label)} ${yen(s.value)} ${percent(s.value, total)}</title></path>`);
    }
    if (share >= MIN_LABEL_SHARE) {
      const mid = (a0 + a1) / 2;
      const [lx, ly] = polar(LABEL_R + (isSel ? 6 : 0), mid);
      const anchor = Math.sin(mid) > 0.25 ? 'start' : Math.sin(mid) < -0.25 ? 'end' : 'middle';
      labels.push(`<text class="slice-label" x="${lx.toFixed(1)}" y="${(ly + 5).toFixed(1)}" text-anchor="${anchor}">${percent(s.value, total).replace('.0%', '%')}</text>`);
    }
  }
  const title = selected ? selected.label : centerTitle;
  const value = selected ? selected.value : total;
  const sub = selected ? percent(selected.value, total) : '税込';
  // 輪の外に書く比率の文字が切れないよう、描画範囲を左右上下に少し広げる
  return `<svg class="donut" viewBox="-28 -12 ${SIZE + 56} ${SIZE + 24}" role="img" aria-label="${escapeHtml(ariaLabel)}">
    ${parts.join('')}
    ${labels.join('')}
    <text class="center-title" x="${C}" y="${C - 18}" text-anchor="middle">${escapeHtml(title.length > 9 ? title.slice(0, 8) + '…' : title)}</text>
    <text class="center-value" x="${C}" y="${C + 10}" text-anchor="middle">${yen(value)}</text>
    <text class="center-sub" x="${C}" y="${C + 32}" text-anchor="middle">${sub}</text>
  </svg>`;
}

/**
 * 内訳の表（名前・金額・比率・比率のバー）
 * @param rows [{key, label, value, colorVar}]  金額の大きい順に並べて渡す
 */
export function shareTable(rows, total, { selectedKey = null, selectable = true, caption = 'カテゴリー' } = {}) {
  if (!rows.length) return '';
  const body = rows
    .map(
      (r) => `<tr class="${selectable ? 'selectable' : ''}${r.key === selectedKey ? ' selected' : ''}" ${selectable ? `data-key="${escapeHtml(r.key)}"` : ''}>
        <td class="sw">${r.colorVar ? `<span class="swatch" style="background: var(${r.colorVar})"></span>` : ''}</td>
        <td class="name">${escapeHtml(r.label)}<div class="meter"><span style="width:${total ? ((r.value / total) * 100).toFixed(1) : 0}%;${r.colorVar ? ` background: var(${r.colorVar})` : ''}"></span></div></td>
        <td class="num">${yen(r.value)}</td>
        <td class="num">${percent(r.value, total)}</td>
      </tr>`,
    )
    .join('');
  return `<table class="share-table">
    <thead><tr><th></th><th>${escapeHtml(caption)}</th><th class="num">金額</th><th class="num">比率</th></tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr><td></td><td>合計</td><td class="num">${yen(total)}</td><td class="num">100%</td></tr></tfoot>
  </table>`;
}
