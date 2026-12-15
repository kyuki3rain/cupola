// The behavior model of a catalog area: <area>.qnt beside <area>.md. Catalog entries name what here states
// them (`- model: <name>`). Written from the goals and the catalog, never from the code: it says what the
// component must do, so that tests generated from it can check the code.
//
// - One module. Pure definitions (`pure def`) for the logic; a decision that could have gone another way
//   is a table or a definition of its own, named, so that a reader sees it and an entry can name it.
// - With state (`var`): `init`, `step` (every operation a user can do, with nondeterministic inputs), and
//   `properties` (every promise that holds in every state, joined with `and`).
// - The examples the goals and entries give are `run <name>Test`.
// - `cupola model check` runs the examples and checks `properties` over random runs.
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

  action step = nondet it = Set("milk", "bread").oneOf()
    list' = add(list, it)

  // --- Properties: what holds in every state.
  val withinLimit = list.length() <= LIMIT
  val properties = and { withinLimit }

  // --- Examples.
  run addAppendsTest = init.then(list' = add(list, "milk")).expect(list == ["milk"])
}
