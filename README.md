# StarNavi — 天体観測・方角ナビゲーション（PWA）

有料API・APIキー不要、端末内オフライン天体計算＋無料気象APIのハイブリッド構成で動作する天体観測・方角ナビゲーションWebアプリ（PWA対応）です。

## 主な特徴
- **完全オフライン天体計算**：[Astronomy Engine](https://github.com/cosinekitty/astronomy)（MIT License）を同梱し、電波圏外でも太陽・月・惑星・恒星・星座・DSOの位置計算／検索／方角ナビが動作。
- **内蔵J2000.0天体カタログ（合計196件）**：恒星137件 / 主要星座25件 / メシエ等DSO25件 / 太陽系天体9件（将来的な HYG Database / OpenNGC 差し替え想定スキーマ）。
- **歳差・章動＋大気差補正**：`Rotation_EQJ_EQD` によりJ2000.0座標を実行時刻の真赤道座標へ変換（例：2026年末のベテルギウスで未補正比 約21.9分角を自動補正）。
- **無料気象・雨雲API連携**：
  - Weather data by [Open-Meteo.com](https://open-meteo.com/)（雲量・風速・降水量・気温・12時間雲量推移・日の出/日の入）
  - [RainViewer API](https://www.rainviewer.com/api.html)（2026年個人利用仕様：過去2時間・`radar.past`のみ・Universal Blue配色・最大ズーム7。`nowcast`/`satellite`不使用）
  - オフライン・CORS失敗時はアプリを落とさず、最終取得時刻付きキャッシュまたは「取得不可」を静かに表示。
- **光害レイヤー**：無断直リンクを行わず、初期値は参考スカイグロー表示。設定から任意のXYZタイルURLまたはローカル静的画像を読み込み可能。
- **観測特化UI**：スマホ縦画面・片手親指操作優先の3段レイアウト、暗所用「赤色表示モード」（`#000000`＋暗赤）、ARカメラ背景（任意）、Screen Wake Lock（任意）、`touch-action: none`／`overscroll-behavior: none`による誤操作防止。

## 非公開リポジトリからの無料HTTPS公開手順（Cloudflare Pages / Netlify）
GitHub Freeプランの GitHub Pages は公開（Public）リポジトリのみ対象のため、非公開（Private）のまま無料でHTTPS配信する場合は **Cloudflare Pages** または **Netlify** との連携が便利です。

1. **Cloudflare Pages**（無料）にログイン →「Create a project」→「Connect to Git」
2. GitHub の `star-navi-app`（Private）を選択
3. ビルド設定：ビルドコマンド **空欄**／出力ディレクトリ **`/`**（ルート）でデプロイ
4. 発行された `https://*.pages.dev` をスマホ・タブレットで開き、「ホーム画面に追加」でPWAインストール
   - （任意）Cloudflare Access の無料枠で自分のメールアドレス認証をかければ完全自分専用として制限可能
