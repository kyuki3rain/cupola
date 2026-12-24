---

name: cupola-feedback
description: Proposes feedback on Cupola itself to the person, and files it as a public Issue of Cupola once they say OK. Use when a merge prints cupola-feedback, when a problem in the work can be shown to be Cupola's, or when told to pass something on to Cupola ("tell Cupola", 「Cupola に言っといて」).
argument-hint: "[epic, or what to pass on]"
---

<!-- cupola:beta -->

# Feedback on Cupola

If `cupola` is not found, run every command as `npx cupola`. Write in the `language` of `.cupola/config.yaml` (English when it is not set).

This skill comes only with prerelease builds, for people trying Cupola out. It **proposes**: nothing is sent before the person has read the whole text and said OK. The Issue is public and under their own GitHub account.

## Whose fault it is

Say plainly that something is Cupola's when you can show it, and only then:

- a command did other than its help, README or skill says, or ended with an error that tells nobody what to do;
- a skill left out a step, contradicts another, or led to the trouble when followed as written.

A skill you did not follow, the product's own code, its tests, the network and other tools are not Cupola's. Where it could be either, write "cause unknown" and what you saw. Do not take the blame to be polite, and do not pass it on to the person either.

## Steps

### 1. Get the numbers

```sh
cupola feedback <epic>     # outside an epic, leave it out: only the build is printed
```

### 2. Draft

Short; leave out a heading with nothing under it, and do not make up praise or trouble.

```markdown
## What got in the way

One line each: the command, skill or stage, what happened, what was expected, and whose it is (Cupola's, with what shows it, or cause unknown).

## What went well

## How it was used

The kind of product in general words ("a web page with a small game").

## Numbers

What `cupola feedback` printed. For changes asked for, how many were new wishes that touching brought out, and how many Cupola could have caught earlier.
```

Leave out what tells which product, person or company it is: names (the epic's too), paths, URLs, numbers of Issues and pull requests, code, the words of the case, and what the person said, even reworded. Of an error message keep only Cupola's own words. Read the draft once more looking only for these. If a problem cannot be told without them, tell the person so and leave it out.

### 3. Propose it

Do not break into work under way: propose after the merge, or when the trouble has stopped the work. Propose at most once for an epic. Show the title and the whole text as it would be filed, and end by asking whether to file it as a public Issue at kyuki3rain/cupola under their account.

- OK: go to step 4. It is for that text only; an OK given for another text or epic does not count.
- Changes: make them and show the whole again.
- No, or no answer to it: drop it and do not come back to it. If they do not want to be asked at all, tell them that deleting `.claude/skills/cupola-feedback/` stops it.

### 4. File it

Put the text they saw into a file outside the repository, then:

```sh
gh issue create --repo kyuki3rain/cupola --title "<title>" --body-file <file>
```

Without `gh`, give them the text and https://github.com/kyuki3rain/cupola/issues/new.

## Report

One line: the URL of the Issue, or that nothing was sent.
