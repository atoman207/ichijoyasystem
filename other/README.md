# other — 実行に不要な作業物

資料は置きません。2026-12-03 に、ここにあった資料はすべてリポジトリ直下の `source/` へ移しました (`source/README.md`。一覧は `source/_index/organize/other-to-source-2026-12-03.csv`)。

| 内容 | 説明 |
|------|------|
| `docs` | `source/_internal/docs` へのリンク (設計メモ・返信の控え。以前の場所の書き方でも開けるように残している) |
| `scripts-phase1/` / `scripts-phase2/` / `scripts-step5/` | 納品物の生成スクリプト。元データは `source/_internal/<段階>/`、出来上がった PDF は `source/17_システム関係（契約・納品物）/` |
| `.smoke-shots/` | ブラウザ疎通テストのスクリーンショット |
| `*.deb` | インストーラー |

- お客様から受け取った資料 → `source/` の分野のフォルダー (01〜99)
- 設計メモ・返信や提案の控え → `source/_internal/docs/`

実行に必要なものはリポジトリ直下のままです (`src/`・`public/`・`scripts/import`・`scripts/chatbot`・`deploy/`・`supabase/` など)。
