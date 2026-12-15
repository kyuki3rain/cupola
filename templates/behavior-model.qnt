// The behavior model of a catalog area: <area>.qnt beside <area>.md. Catalog entries name what here states
// them (`- model: <name>`). In a spec it is written from the goals and the catalog, never from the code: it says
// what the component must do. In a catalog it is written from the code as it is today.
//
// - One module, and it has state: `init`, `step`, and `properties`. `step` chooses among one action per
//   operation a user can do (`action step = any { addAction, removeAction }`), each choosing its inputs with
//   `nondet` from small sets that reach every input class the operation takes: empty, one, duplicates, letter case, surrounding and inner spaces, punctuation and symbols, letters beyond ASCII, the limits. The traces record
//   the action taken and the inputs chosen (`mbt::actionTaken`, `mbt::nondetPicks`): that is what the
//   conformance test replays, so even an area of pure functions keeps the last result in a `var`.
// - Pure definitions (`pure def`) for the logic; a decision that could have gone another way is a table or a
//   definition of its own, named, so that a reader sees it and an entry can name it.
// - `properties`: every promise that holds in every state, joined with `and`.
// - The examples the goals and entries give are `run <name>Test`; `cupola model check` runs them. Give an
//   example an `expect` for each thing it promises, not only for its last state.
// - Behavior that cuts across areas (where data is kept, usage errors) lives in the area that owns it; another
//   area's model uses a stand-in for it rather than repeating it.
//
// Quint pitfalls:
// - Strings are compared only for equality: no lower-casing, ordering or substrings. Model a text whose letters
//   matter as a list of one-letter strings with the tables the decision needs (which letters fold together,
//   in what order they sort), and let the conformance test join the letters.
// - Names Quint has built in cannot be reused: item, to, exists, fold, contains, and others.
// - An action with parameters says its type: `action add(x: str): bool = …`.
// - Guard an index before using it: `if (i < l.length()) l[i] else …`; `range(a, b)` with b < a is empty.
module {{area_in_snake_case}} {
  // --- Types: what the component takes and gives.
  type Item = str

  // --- Decisions: tables and definitions an entry can name.
  pure val LIMIT = 100

  // --- Operations: pure, so that tests can replay them against the code.
  pure def add(list: List[Item], it: Item): List[Item] =
    if (list.length() < LIMIT) list.append(it) else list

  // --- State, for random runs.
  var list: List[Item]

  action init = list' = []

  action addOne = nondet it = Set("milk", "bread").oneOf()
    list' = add(list, it)

  action step = any { addOne }

  // --- Properties: what holds in every state.
  val withinLimit = list.length() <= LIMIT
  val properties = and { withinLimit }

  // --- Examples.
  run addAppendsTest = init.then(list' = add(list, "milk")).expect(list == ["milk"])
}
