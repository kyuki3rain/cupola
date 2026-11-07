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
  and how the contracts compose. Humans judge only at a few gates — agreeing on
  the epic, answering decision cards, accepting changes, releasing, and
  deciding whether a problem is solved — and the AI works
  through to the next gate without stopping. Humans do not review code; they
  read behavior changes, assumed requirements, and verification results, kept
  in a **behavior catalog** that maps requirements to tests and their latest
  results.
- **Skills** that run the method on Claude Code, delegating spec generation and
  implementation to cc-sdd, including skills that build and run end-to-end
  verification for each component.
- **A small CLI**, distributed via `npx`, that installs the skills and handles
  the deterministic parts (status derivation, traceability, self-checks, and
  access to the code host and tracker). GitHub is the first code host, behind
  an adapter; work items can be plain files instead of GitHub issues.

The method works in components, so a single repository, a monorepo, and a
system split across several repositories run the same way; only the CLI deals
with where components live.

See the [design](docs/design.md) for details, and [origin](docs/origin.md) for
the trial operation the method was generalized from.

## 日本語

> **作り直し中です。** Cupola は、[cc-sdd](https://github.com/gotalab/cc-sdd)
> を土台にした AI ネイティブな開発手法のスキル配布システムとして作り直しています。
> 以前の実装（GitHub の issue から Claude Code を動かす Rust のデーモン）は
> `legacy-v0.1.0` タグと `legacy` ブランチに残しています。
> 設計は [docs/design.ja.md](docs/design.ja.md)、元になった試験運用の記録は
> [docs/origin.ja.md](docs/origin.ja.md) を参照してください。

## License

[Apache-2.0](LICENSE)
