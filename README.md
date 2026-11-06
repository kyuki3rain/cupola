# Cupola

> **Status: being rebuilt.** Cupola is being rewritten as a distribution of
> skills for an AI-native development workflow built on top of
> [cc-sdd](https://github.com/gotalab/cc-sdd).
>
> The previous implementation (a Rust daemon that drove Claude Code from GitHub
> issues) is archived at the [`legacy-v0.1.0`](../../tree/legacy-v0.1.0) tag and
> the [`legacy`](../../tree/legacy) branch.

## What Cupola will be

Humans define how the system should behave; AI builds it.

- **A method**: three work item types (`case` → `epic` → `spec`), where an
  epic holds the whole-system requirements, the contract of each component,
  and how the contracts compose. Humans act only at a few gates — agreeing on
  the epic, answering decision cards, and accepting changes — and the AI works
  through to the next gate without stopping. Humans do not review code; they
  read behavior changes, assumed requirements, and verification results, kept
  in a **behavior catalog** that maps requirements to tests and their latest
  results.
- **Skills** that run the method on Claude Code, delegating spec generation and
  implementation to cc-sdd, including skills that build and run end-to-end
  verification for each repository.
- **A small CLI**, distributed via `npx`, that installs the skills and handles
  the deterministic parts (status derivation, traceability, self-checks, and
  access to the code host and tracker). GitHub is supported but not required.

Both single-repository projects and multi-repository projects coordinated from
a hub repository are supported.

See the [design](docs/design.md) for details.

## 日本語

> **作り直し中です。** Cupola は、[cc-sdd](https://github.com/gotalab/cc-sdd)
> を土台にした AI ネイティブな開発手法のスキル配布システムとして作り直しています。
> 以前の実装（GitHub の issue から Claude Code を動かす Rust のデーモン）は
> `legacy-v0.1.0` タグと `legacy` ブランチに残しています。
> 設計は [docs/design.ja.md](docs/design.ja.md) を参照してください。

## License

[Apache-2.0](LICENSE)
