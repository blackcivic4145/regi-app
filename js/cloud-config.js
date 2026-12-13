// iCloud（CloudKit）同期の設定
// 理由: iPhone と iPad の売上を iCloud 経由で同期するため。値は CloudKit Console で作成・発行したものを入れる。
//       ※ apiToken はパスワードではない（このトークンだけでは、Apple ID でサインインした本人のデータは読めない）。
//          また、許可するドメインを blackcivic4145.github.io に限定して発行する
// 変更日: 2026-12-13（コンテナIDとAPIトークンを記入）

export const CLOUD_CONFIG = Object.freeze({
  /** iCloud コンテナID（例: 'iCloud.com.blackcivic4145.kantanregi'） */
  containerId: 'iCloud.com.blackcivic4145.kantanregi',
  /** CloudKit Console の「Tokens & Keys」で発行した API トークン */
  apiToken: '6f73bbe9c6aac439b53d580012bff41ac88a38a49d2674d089d0d8140707b917',
  /**
   * 'development'（開発用）または 'production'（本番用）
   * 試験中は development を使う（書き込んだときにデータの型が自動で作られるため）。
   * 本番で使う前に、CloudKit Console で「Deploy Schema Changes」を行い production に切り替える
   */
  environment: 'development',
  /** 売上データを入れる専用の区画（ゾーン）の名前 */
  zoneName: 'RegiZone',
});
