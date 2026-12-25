---
name: cupola-sort
description: Reads what people said on a Cupola epic (remarks, answers to questions, words with an agreement) and sorts it by the stage to redo from. Use when cupola wait or cupola status shows what people said.
argument-hint: "[epic]"
---

# Sort what people said

If `cupola` is not found, run every command as `npx cupola`. Write what people read, `-c` included, in the `language` of `.cupola/config.yaml` (English when it is not set).

Words are recorded and never rewritten. Nothing goes on until they are sorted. `cupola status` shows them at any time.

## 1. Read

Say again in one sentence what each of them means. Where one holds two matters, take them apart. Tell apart a request for a change, a question and an impression. For a question, run the product and see before answering. If behind the question there is "I thought it would do this", suspect a mismatch. Ask the person only when getting it wrong would change the experience.

## 2. Decide where it goes

Go not by how strong the words are but by **what has to change to answer them**.

| Goes to | When |
|---|---|
| `use-case` | The thing wanted is different: a scenario, or a requirement a person gave, changes or is added |
| `behavior` | It is the thing wanted, but how the product behaves changes, or a recommended requirement does. Answers to questions usually go here too |
| `finish` | The behavior is right; how it is built or looks is not |
| `none` | Nothing to change. Only a question, only an impression, or an answer that takes what you proposed as it is |

- If there are several and they go to different places, take the earliest stage. Redoing from there takes care of the rest.
- Read closely the words that come with a "yes" to loosening a promise. If they change nothing else, `none`. If a condition comes with them ("but only …"), `behavior`: change the proposal to that condition and show it again with `cupola ask --loosens`.
- A wish the case does not contain is not dealt with in this epic. After checking with the person, make it a new case in their exact words with `cupola case`, and sort it as `none`.
- What a later stage will answer may be sorted to that stage (at the behavior stage, "the color is too faint" is `finish`). The stage does not move now; `cupola status` shows it under "To be done at this stage" when that stage comes. If earlier and later are mixed, take the earlier stage and write both in `-c`.

```sh
cupola sort behavior -n 2 -c "\"15 minutes is short\": make it 30. \"The color is faint\": darker in the implementation"
```

`-n` is how many you read. If more came in while you were reading, it stops: read again. People see `-c` when they next touch it. **Quote the words one by one and write what you will do about each.** For an answer, say which question it was to.

## 3. Go on

Follow the "Next" that `cupola sort` prints. `use-case`: cupola-prototype, for what changes. `behavior`: cupola-behavior. `finish`: cupola-build from step 2.
