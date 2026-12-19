# 振る舞いのファイルの形

`.cupola/behaviors/<入口>/<名前>.yaml`。項目は `label`・`condition`・`result`・`examples` だけ。

- `label`: 人が読む短い名前
- `condition`: 条件を言葉で
- `result`: 結果を言葉で
- `examples`: 一つ以上。それぞれ `name`（その振る舞いの中で一意にする。シナリオは `<入口>/<振る舞い>: <name>` で指す）・`before`（任意、先に与える入力の列）・`input`・`output`

例はそれぞれ新しく立てたコンポーネントで流れる。output は書いた項目だけ比べる。

## http（API）

| | 項目 |
|---|---|
| input | `method`（省くと GET）・`path`・`body`・`headers` |
| output | `status`・`body`（JSON は丸ごと一致）・`headers`（書いた名前だけ） |

## stdio（CLI）

| | 項目 |
|---|---|
| input | `args`（列）・`stdin` |
| output | `stdout`・`stderr`・`exit`（前後の空白は除いて比べる） |

HOME は例ごとに空のディレクトリ。ファイルに残る状態は `before` で作る。

## web（画面）

| | 項目 |
|---|---|
| input | `goto`（省くと最初は `/`）・`do`（操作の列） |
| output | `see`（見える文字の列）・`not_see`（見えない文字の列） |

操作: `click: 足す`（ボタン・リンク・文字）、`fill: [欄の名前, 値]`（ラベルか placeholder）、`check: ラベル`、`uncheck: ラベル`、`press: Enter`。文字は完全一致で探す。
