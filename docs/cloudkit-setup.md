# iCloud（CloudKit）同期の準備手順

iPhone と iPad の売上を iCloud で同期するための準備である。Shingo さんの Apple Developer アカウントで iCloud の保存場所（コンテナ）と API トークンを用意し、ご家族の端末で接続テストを行う。

CloudKit Console や Developer サイトの画面の表記は、Apple 側の変更で変わることがある。見当たらない項目があれば、その画面のスクリーンショットを送ってほしい。

## 全体の流れ

1. iCloud コンテナを作る（Shingo さん・Mac）
2. API トークンを発行する（Shingo さん・Mac）
3. コンテナ ID と API トークンを開発側に送る → 設定ファイルに入れて公開する
4. ご家族の iPad・iPhone で接続テストを行い、ログを送る
5. テストが通ったら、自動同期を開発用の環境で試す（v1.4.0）
6. 2台で問題がなければ、本番環境へ反映して切り替える

## 1. iCloud コンテナを作る

1. Mac の Safari で https://developer.apple.com/account を開き、Shingo さんの Apple Developer アカウントでサインインする。
   - 画面に「Apple Developer Program License Agreement が更新されました」と出ている場合は、先に「確認して同意」から内容を確認して同意する。同意するまで「証明書、ID、プロファイル」の下のリンクが表示されないことがある。
2. 「証明書、ID、プロファイル」の下の **「ID（Identifiers）」** を開く。リンクが見当たらない場合は、https://developer.apple.com/account/resources/identifiers/list を直接開く。
3. 「＋」を押し、種類の一覧から **「iCloud Containers」** を選んで「Continue」。
4. 次のように入力して「Continue」→「Register」。
   - Description：`かんたんレジ`（英数字しか入らない場合は `KantanRegi`）
   - Identifier：`iCloud.com.blackcivic4145.kantanregi`（先頭の `iCloud.` は自動で付く場合がある）

> 次の手順の CloudKit Console にこのコンテナが出てこない場合は、Xcode で空の iOS アプリを作り、「Signing & Capabilities」→「＋ Capability」→「iCloud」を追加し、「CloudKit」にチェックを入れて、Containers で上のコンテナを選ぶ（アプリは App Store に出さなくてよい）。

## 2. API トークンを発行する

1. Mac の Safari で https://icloud.developer.apple.com を開き、「CloudKit Database」を開く。
2. 画面上部のコンテナ選択で `iCloud.com.blackcivic4145.kantanregi` を選ぶ。
3. 左のメニューから **「Tokens & Keys」** を開き、「API Tokens」の **「＋」（New API Token）** を押す。
4. 次のように設定して「Save」。
   - Name：`regi-web`
   - Sign In Callback（サインイン後の戻り先）：**URL Redirect（カスタム URL）** を選び、`https://blackcivic4145.github.io/regi-app/cloud-callback.html` を入力
   - Allowed Origins（使えるドメイン）：**Specific domains** を選び、`https://blackcivic4145.github.io` を入力（`https://` を付けると保存できない場合は付けずに入力）
5. 作成された API トークンの値（長い英数字）をコピーする。

API トークンはパスワードではない。このトークンだけでは、Apple ID でサインインした人の非公開データは読めない。また、使えるドメインを `blackcivic4145.github.io` に限定する。設定ファイル（`js/cloud-config.js`）に書き込み、公開リポジトリに置くことになる。

## 2-2. データの型（レコードタイプ）を登録する

Web 経由の書き込みでは、データの型が自動では作られない。CloudKit Console で1つだけ登録する。

1. CloudKit Console で、画面上部が `iCloud.com.blackcivic4145.kantanregi` › **Development** になっていることを確認する。
2. 左のメニュー「Schema」の **「Record Types」** を開き、**「＋」**（新しいレコードタイプ）を押す。
3. 名前に **`RegiItem`**（大文字・小文字もこのとおり）を入力して保存する。
4. 作成した `RegiItem` を開き、項目（Field）を次の6つ追加して「Save」。

| 項目名（Field Name） | 種類（Field Type） |
|---|---|
| `kind` | String |
| `payload` | String |
| `dayKey` | String |
| `deviceId` | String |
| `deleted` | Int(64) |
| `updatedAt` | Int(64) |

インデックス（Indexes）の追加は不要である。

## 3. 開発側に送るもの

- コンテナ ID（例：`iCloud.com.blackcivic4145.kantanregi`）
- API トークンの値

受け取ったら `js/cloud-config.js` に入れて公開する。急ぐ場合は、テスト画面の「うまく戻れないとき・設定を入力するとき」から、端末ごとに直接入力することもできる。

## 4. ご家族の端末で接続テストを行う

iPad と iPhone の両方で行う。

1. ネットにつないだ状態で、ホーム画面の「レジ」アイコンからアプリを開く。上に「新しい版を読み込みました」と出たら「再読み込み」を押す。
2. 下のタブの「設定」→ 左上の「iCloud同期」の欄にある **「接続テスト（うまくいかないとき）」** を押す（v1.3.x では「このアプリについて」の「iCloud同期のテスト（準備中）」）。
3. 「状態」のコンテナ ID が表示されていることを確認する。
4. **「Apple ID でサインイン」** を押し、**ご家族の Apple ID** でサインインする。
   - サインイン画面で **「サインインしたままにする」にチェック** を入れる（入れないと30分で切れる。入れると2週間）。
   - 確認コードはご家族の端末に届く。
5. テスト画面に戻り、「サインイン」が「サインイン中」になっていることを確認する。
   - Safari の画面に戻ってしまった場合は、その画面の「トークンをコピー」を押し、ホーム画面のアプリのテスト画面で「トークンを貼り付け」に貼り付けて「このトークンでサインイン」を押す。
6. **「テストを実行」** を押し、7つの確認が「✓ OK」になるかを見る。
7. 結果に関係なく **「ログをコピー」** を押し、その内容を送る（トークンなどの秘密の値はログに入らない）。

## 5. 自動同期を試す（開発用の環境・v1.4.0）

接続テストは 2026-12-13 に iPad で7つすべて OK になった。v1.4.0 でレジ本体に自動同期を組み込んだ。まだ開発用の環境（development）に保存している。

1. iPad と iPhone で、アプリを開いて「再読み込み」し、「設定」の下にある版が「バージョン 1.4.0」になっていることを確認する。
2. 「設定」→ 左上の「iCloud同期」→ **「同期を始める」** を押す。サインインしていなければ Apple ID のサインイン画面に移るので、**ご家族の Apple ID** でサインインする（「サインインしたままにする」にチェック）。
3. 2台とも「状態」が「オン」になり、**ID が同じ**であることを確認する。
4. 片方で会計し、もう片方で「売上履歴」を開いて（または「今すぐ同期」を押して）、その会計が届くことを確認する。取消・書き出し・カテゴリーの追加も同じように確かめる。
5. 様子がおかしいときは、「接続テスト（うまくいかないとき）」から「ログをコピー」して送る。

v1.6.0 で経費も同期の対象にした。iCloud 側は同じ RegiItem 型を使い（レコード名の先頭が `exp-`）、CloudKit Console での追加の登録はいらない。レシート写真は同期しない。

## 6. 本番環境に切り替える

開発用の環境は、CloudKit Console からリセットできてしまうなど、ふだんの売上を置く場所には向かない。2台で問題がなければ、次の順で本番環境（production）に切り替える。

1. CloudKit Console の左下 **「Deploy Schema Changes…」** を押し、RegiItem の型が本番に反映される内容であることを確認して **「Deploy」** を押す（本番に反映した型や項目は、あとから消せない）。
2. 開発側で `js/cloud-config.js` の `environment` を `'production'` に変え、版を上げて公開する。
3. 2台でアプリを再読み込みする。同期先が変わったことをアプリが判断し、端末の中の売上を本番の保存先へ送り直す（端末の売上は消えない）。サインインが求められた場合は、もう一度サインインする。
