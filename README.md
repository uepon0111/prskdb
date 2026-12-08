# Sekai Music DB

Project Sekai の楽曲データベースと音楽プレイヤーです。

- アプリ本体: `index.html`
- 再生エンジン: `js/playback-engine.js`
- Service Worker: `sw.js`
- 設計メモ: `docs/playback-design.md`

再生エンジンのテストは依存なしで実行できます。

```sh
node --test 'tests/*.test.mjs'
```
