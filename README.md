# Cupola

> **Status: beta.**

Cupola is a way of building software with AI agents in which **people decide how the system should
behave, and AI builds it**. You agree on use cases and examples; the AI writes the tests and the code,
works through to the next point where a person is needed, and shows you what changed in behavior and
how it was verified. You don't review code.

It runs in [Claude Code](https://claude.com/claude-code) as `cupola-*` skills and a small CLI, on top of
[cc-sdd](https://github.com/gotalab/cc-sdd).

```sh
npx @kyuki3rain/cupola init   # in your repository
```

Then, in Claude Code: `cupola-init`.

- **A few gates, nothing in between.** People start an epic, accept changes, release, and judge
  whether the problem is gone (start, acceptance, release, resolution). In between, the AI stops only to
  raise the rare decision card, or when it is blocked; it never stops just to ask.
- **A behavior catalog.** What the system promises, one line per behavior, traced to the tests that
  check it and their latest results.
- **Any shape of system.** One repository, a monorepo, or several repositories, in components.
- **Nothing to keep in your head.** `cupola status <work>` always names whose turn it is and the one
  thing to do next.

Read the **[guide](docs/guide.md)** to set up a project and take a first problem to its release.
The [model](docs/model.md) describes the design Cupola is moving to.

## 日本語

> **ベータ版です。**

Cupola は、AI エージェントと一緒にソフトウェアを作るための進め方です。**システムがどう振る舞うべきかは人が決め、作るのは AI です。** 人はユースケースと例について合意します。AI はテストとコードを書き、人が必要になるところまで進みます。そして、振る舞いの何が変わったか、どう確かめたかを見せます。人はコードをレビューしません。

[Claude Code](https://claude.com/claude-code) の上で、`cupola-*` スキルと小さな CLI として動きます。土台は [cc-sdd](https://github.com/gotalab/cc-sdd) です。

使い方は **[ガイド](docs/guide.ja.md)** を見てください。
Cupola がこれから移る設計は [モデル](docs/model.ja.md) にあります。

## License

[Apache-2.0](LICENSE)
