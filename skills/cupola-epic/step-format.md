# シナリオの手順の形

`.cupola/behaviors/<入口>/<名前>.yaml`。項目は `label`・`condition`・`result`・`examples` だけ。

```yaml
label: タスクを完了にする
condition: ある番号のタスクに done を送ったとき
result: そのタスクの done を送った値にして返す
examples:
  - name: 牛乳を完了にする
    before:
      - { method: POST, path: /todos, body: { title: 牛乳 } }
    input: { method: PATCH, path: /todos/1, body: { done: true } }
    output: { status: 200, body: { id: 1, title: 牛乳, done: true } }
```

- `label`: 人が読む短い名前
- `condition`: 条件を言葉で
- `result`: 結果を言葉で
- `examples`: 一つ以上。それぞれ `name`（そのファイルの中で一意にする。シナリオは `<入口>/<名前>: <name>` で指す）・`before`（任意、先に与える入力の列）・`input`・`output`

シナリオでは、手順の `input` を順に送り、`output` を確かめる（`before` は流れない）。仕上がりの段では、例を一つずつ、新しく立てた製品でも流す（こちらは `before` から）。output は書いた項目だけ比べる。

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

操作: `click: 足す`（ボタン・リンク・文字。同じ名前が並ぶなら `click: [パネル, 8]` で見えているものの 8 番目。押せるようになるまで待つ）、`fill: [欄の名前, 値]`（ラベルか placeholder）、`check: ラベル`、`uncheck: ラベル`、`press: Enter`（`Shift+Tab` のような組も使える）。文字は完全一致で探す。
