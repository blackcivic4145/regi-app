# 文字読み取り（OCR）の部品

レシートの写真から文字を読み取るために使う、外部の部品である（2026-12-13 v1.7.0 で追加）。
端末の中だけで読み取り、写真を外部に送らない。初めて読み取るときに約20MBを読み込み、2回目からはブラウザに保存した分を使う。

| ファイル | 元の配布物 | 版 | ライセンス |
|---|---|---|---|
| `tesseract.min.js`・`worker.min.js` | npm `tesseract.js` の `dist/` | 7.0.0 | Apache-2.0（`LICENSE-tesseract.js.txt`） |
| `core/tesseract-core-*-lstm.wasm.js` | npm `tesseract.js-core` | 7.0.0 | Apache-2.0（`LICENSE-tesseract.js-core.txt`） |
| `lang/jpn.traineddata.gz` | npm `@tesseract.js-data/jpn` の `4.0.0/` | 1.0.0 | Tesseract の学習データ（Apache-2.0）、配布パッケージは MIT |

- `core/` の3つは、端末が対応している命令（SIMD など）に合わせて、どれか1つだけが読み込まれる。
- 日本語の学習データは、3枚の実際のレシートで比べて、`4.0.0_best_int`（約2MB）より読み取りの正確さが高かった `4.0.0`（約16MB）を使っている。
- 更新するときは、上の3つの npm パッケージから同じ場所へ置き換える。
