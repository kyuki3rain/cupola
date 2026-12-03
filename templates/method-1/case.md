---
kind: case
method: 1
id: {{case-id}}                # kebab-case name: the symptom, never a solution; also the file name
title: "{{the symptom, as the affected person would say it}}"   # inside the quotes, write \" for a quote
filed: {{YYYY-MM-DD}}
origin: {{omit when filed by a human directly | <work-kind> <work-id> [<phase> | look-back]}}   # work-kind: spec | fix | fix-spec | catalog | epic
relation: {{omit | independent | worked-around <work-id>#A<n>}}
impact: {{confirmed | unconfirmed}}
closed:                        # tracker state, written only by cupola-resolve: YYYY-MM-DD resolved
---

<!--
HUMAN layer only: a case is a problem, never a solution.
- github-issues tracker: the same body is the issue body; front matter keys other than title go into
  a hidden cupola:case block at the end, `closed` is the issue state, and Log entries are comments.
- files tracker: this file, on the hub's `cupola/work` branch.
-->

## Problem

{{Who is affected, what they try to do, and what happens instead. Observable, with an instance if there is one.}}

## Solved when

<!-- Observable states, numbered S1, S2, … Never renumbered. Each is something a human can check at resolution. -->
- S1 {{observable state}}
- S2 {{observable state}}

## Candidates for an epic

<!-- Solutions mentioned when the case was filed, kept apart from the problem. Optional: leave the whole section out when none were. -->
- {{idea}}

## Log

<!-- Append-only. One line per event that a human or a skill must see later: an epic aborted (with the reason),
     "not solved yet" at resolution (with the reason), a reopen. Newest last. Empty when filed: leave the heading only. -->
