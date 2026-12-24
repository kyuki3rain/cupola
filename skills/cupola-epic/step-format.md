# How a scenario's step is written

`.cupola/behaviors/<entrance>/<name>.yaml`, with `label`, `condition`, `result` and `examples` and nothing else. The entrance is where the product is used: an endpoint (`post-todos`), a subcommand (`add`), a screen (`todo-list`).

```yaml
label: Complete a task
condition: done is sent to the task with a given number
result: that task is returned with done as it was sent
examples:
  - name: complete milk
    before:
      - { method: POST, path: /todos, body: { title: milk } }
    input: { method: PATCH, path: /todos/1, body: { done: true } }
    output: { status: 200, body: { id: 1, title: milk, done: true } }
```

- `label`: a short name for people
- `condition`: the condition in words
- `result`: the result in words
- `examples`: one or more, each with `name` (unique in the file; a scenario points at it as `<entrance>/<name>: <name>`), `before` (optional: a list of inputs given first), `input` and `output`

In a scenario the steps' `input`s are sent in order and each `output` is checked (`before` is not run). At the finish stage each example also runs alone, on a product freshly started (this one from its `before`). Only what is written in output is compared.

## http (API)

| | Keys |
|---|---|
| input | `method` (GET when left out), `path`, `body`, `headers` |
| output | `status`, `body` (JSON has to match whole), `headers` (only the names written) |

## stdio (CLI)

| | Keys |
|---|---|
| input | `args` (a list), `stdin` |
| output | `stdout`, `stderr`, `exit` (space around the text is ignored) |

HOME is an empty directory for each example. Make state that stays in files with `before`.

## web (screens)

| | Keys |
|---|---|
| input | `goto` (at first `/` when left out), `do` (a list of actions) |
| output | `see` (a list of texts that can be seen), `not_see` (a list of texts that cannot) |

Actions: `click: Add` (a button, link or text; where the same name appears more than once, `click: [Panel, 8]` is the 8th that can be seen; it waits for it to come up, 5 seconds at most, and until it can be pressed), `fill: [name of the field, value]` (its label or placeholder), `check: label`, `uncheck: label`, `press: Enter` (combinations such as `Shift+Tab` too). Texts are matched whole.

What the page stores in the browser stays between the steps of one scenario, and starts empty in the next. What cannot be seen as text (a color, a position) cannot be written in `output`: show it by a later step whose text depends on it, or leave it to the product's own tests.
