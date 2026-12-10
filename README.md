# Cupola

> **Status: beta.**

Cupola is a development flow for working with AI agents: a harness and a software factory in which
**requirements define intent, tests define and verify behavior, and AI implements**. People agree on use
cases; the AI writes the tests and the code, works through to the next gate, and shows what changed in
behavior and how it was verified. You don't review code.

It runs in [Claude Code](https://claude.com/claude-code) as `cupola-*` skills and a small CLI, on top of
[cc-sdd](https://github.com/gotalab/cc-sdd).

```sh
npx @kyuki3rain/cupola init   # in your repository
```

Then, in Claude Code: `cupola-init`, and `cupola` to say what you want.

- **Three gates, nothing in between.** People judge at start (G1), acceptance (G2), and release (G3).
  The AI otherwise stops only when a person says "wait"; its own questions come with a recommendation
  and do not hold the work up.
- **A behavior catalog.** What the system promises, one line per behavior, traced to the tests that
  check it and their latest results.
- **Epics, catalogs, operations, and cases.** Change the system, record what it does today, follow a
  released runbook, and judge whether a need was met.
- **Any shape of system.** One repository, a monorepo, or several, in components; GitHub or plain git.
- **Nothing to keep in your head.** `cupola` always names whose turn it is and the one thing to do next.

Read the **[guide](docs/guide.md)** to set up a project and take a first epic to its release. The
[model](docs/model.md) describes the design.

## 日本語

> **ベータ版です。**

Cupola は、AI エージェントと働くための開発フロー（ハーネスであり、ソフトウェアファクトリー）です。**要件が意図を定め、テストが振る舞いを定めて確かめ、実装は AI が行います。** 人はユースケースについて合意します。AI はテストとコードを書き、次のゲートまで進み、振る舞いの何が変わったか、どう確かめたかを見せます。人はコードをレビューしません。

[Claude Code](https://claude.com/claude-code) の上で、`cupola-*` スキルと小さな CLI として動きます。土台は [cc-sdd](https://github.com/gotalab/cc-sdd) です。

使い方は **[ガイド](docs/guide.ja.md)** を見てください。
設計は [モデル](docs/model.ja.md) にあります。

## License

[Apache-2.0](LICENSE)
