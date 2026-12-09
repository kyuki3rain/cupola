---
kind: operations
method: 1
compatibility: required          # required | not-required — the default for every epic
compatibility-reason: {{why, e.g. "other teams call this API; a field they use stays for two releases"}}
---

<!--
Operations profile. Project-owned: Cupola creates it at `init` and never overwrites it.
- HUMAN layer: "How the system is used" — a few lines, through use cases.
- PRECISE layer (after `<!-- precise layer -->`): one ENTRY per item (heading = fixed item key), read by agents deciding on their own.
  Every entry has `- status: confirmed | estimated | unset` and `- source:`. Estimated and unset items are
  treated conservatively (safe side for irreversible operations; add nothing not required otherwise).
- `init` replaces every placeholder below: with what the interview established, or with the fixed phrase
  `Not known yet.` (in the configured language) and `status: unset`. No placeholder remains after `init`.
- A person's answers (to a question of the AI) about operational properties are added here as new entries or as changed values,
  with `- source: case <case>`; answers in the `cupola-init steering` dialogue with `- source: steering <YYYY-MM-DD>`.
- A spec overrides an item only in its requirements.md ("Operations overrides"), naming the item key.
-->

# Operations profile

## How the system is used

{{Who uses it, from where, how often, and what they rely on it for. Three to six lines.}}

<!-- precise layer -->

## Items

### lifetime
{{How long the system and its data are expected to live.}}
- status: {{confirmed | estimated | unset}}
- source: {{init | case <case>}}

### frequency
{{How often each kind of use happens; peaks.}}
- status: unset
- source: init

### operators
{{Who runs it and who is on call.}}
- status: unset
- source: init

### inputs
{{What comes in, from whom, how trusted.}}
- status: unset
- source: init

### outputs
{{What goes out and the side effects on other systems.}}
- status: unset
- source: init

### irreversibility
{{Operations that cannot be undone (deletes, payments, messages sent, published interfaces).}}
- status: unset
- source: init

### failure-impact
{{What a failure costs, and who notices it first.}}
- status: unset
- source: init

### concurrency
{{Simultaneous users or jobs touching the same data.}}
- status: unset
- source: init

### constraints
{{Limits: budgets, quotas, regulations, platforms.}}
- status: unset
- source: init

### exposure
{{Who can reach the system and from where (public internet, VPN, internal only, per interface).}}
- status: unset
- source: init

### deployment
{{How main is deployed, and the order of repositories when an epic is released.}}
- status: unset
- source: init

### rollback
{{How a release is rolled back, and how long it takes.}}
- status: unset
- source: init

### old-clients
{{How long old clients must keep working.}}
- status: unset
- source: init

### noticing-failures
{{How failures are noticed (alerts, users), and how a case is opened.}}
- status: unset
- source: init

## Unacceptable failures

<!-- One entry per failure that must never happen. ID: `unacceptable.<name>`. Never fixed or provisionally
     fixed without a person's decision. -->

### unacceptable.{{name}}
{{The failure, as users or the business would experience it.}}
- status: confirmed
- source: init
