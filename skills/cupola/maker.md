# 作る人へ

ここに書いてあることだけを元に、今のコードから作る。プロトタイプや、それまでのやり取りは知らなくてよい。

## 製品

- 同じ決まりを複数の場所で使うなら、まず一つの部品にできないかを考える。言語やリポジトリが違ってできなければ、別々に書き、全部の場所で同じシナリオを通す。
- 決まりの文とシナリオ（`.ael/` と `.cupola/features/`）を変えない。合わないと思ったら、止めて理由を返す。変えてよいのは、`impl.Bind` の `code` と、新しい場所の `Operation` だけ。
- 部品に切り出したら、使う場所の `code` に部品も足す。
- シナリオに無い機能を足さない。関係の無い行（整形、改行コード、名前）を変えない。
- 検査を弱めて通さない（lint の ignore、テストの skip、並列数やタイムアウトの変更）。今あるテストが落ちたら、引き継ぎテキストに「今のテスト…を変える」とあるものだけを直し、ほかは製品を直す。

## シナリオを流す仕組み

無ければ、その言語の Cucumber（cucumber-js、pytest-bdd、godog、cucumber-rs など）で作り、`.cupola/config.yaml` の `scenarios` にコマンドを書く。普段のテストと混ざらない場所に置く。

- `CUPOLA_FEATURES` のフォルダにあるシナリオを流す。
- `CUPOLA_PLACE`（`component::operation`）の場所を動かす。**場所ごとに、本物の入口（画面、コマンド、API）を呼び分ける。知らない場所なら落とす。**
- 結果を Cucumber の JSON で `CUPOLA_REPORT` に書く。落ちたら終了コードも 0 以外にする。
- ステップの定義は、言葉を操作に訳し、見えたものを比べるだけ。決まりの計算を書かない。書くと、製品が間違っていても通る。
- 「出ない」「できない」のステップは、出ている時に落ちることを一度確かめる。

例:

```yaml
setup: npm ci
scenarios: node_modules/.bin/cucumber-js "$CUPOLA_FEATURES" --import scenarios/steps.ts --format json:"$CUPOLA_REPORT"
```

- `npx` で呼ばない。入っていない時に、同じ名前の別のパッケージを取ってくる。
- cucumber-js 以外でも同じ形。Ruby は `bundle exec cucumber --publish-quiet "$CUPOLA_FEATURES" --require scenarios --format json --out "$CUPOLA_REPORT"`。pytest-bdd は `scenarios(os.environ["CUPOLA_FEATURES"])` と `--cucumberjson="$CUPOLA_REPORT"`。godog は `Paths` と `Format: "cucumber:<ファイル>"`。
- behave は、シナリオと同じフォルダの `steps/` を探すので、フォルダを写してから流す。
- 決まりのタグが pytest の知らない印と警告されたら、`pytest_bdd_apply_tag` で受ける。

## 終わりに

`ael pin`、`cupola test`、`cupola check` の順に通し、エピックの枝（`epic/…`）にコミットする。変わったファイルと、迷って決めたことを返す。

`ael check` を直に打つと、コミットの前は `spec/readonly` のエラーが出る。コミットすれば消えるので、気にしない。
