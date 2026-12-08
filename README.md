# Sekai Music DB

Project Sekai の楽曲データベースと音楽プレイヤーです。

- アプリ本体（UIと画面遷移）: `index.html`
- 純粋ロジック（検索・絞り込み、再生リスト、共有、読み上げ文）: `js/app-core.js`
- 再生エンジン: `js/playback-engine.js`
- Service Worker: `sw.js`
- 設計メモ: `docs/playback-design.md`

テストは依存なしで実行できます。

```sh
node --test 'tests/*.test.mjs'
```
