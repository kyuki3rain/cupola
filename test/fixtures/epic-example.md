---
kind: epic
method: 1
id: shared-lists
title: List owners can share a list with another person by email
cases: [lists-cannot-be-shared]
compatibility: required
specs:
  - component: api
  - component: web
    after: [api]
---

# List owners can share a list with another person by email

Anyone who owns a list can now share it by typing an email address. The other person finds it under
"Shared with me" and can tick items; the owner can stop sharing at any time.

## Cases
- `lists-cannot-be-shared` — S1 → U1 (E1) · S2 → U2 (E2) · S3 → U3 (E3)

## Use cases
```mermaid
flowchart LR
  owner([List owner]) --> U1[U1 Share a list]
  owner --> U3[U3 Stop sharing]
  guest([Guest]) --> U2[U2 Use a shared list]
```

## U1 Share a list

The owner opens a list, chooses Share, and types an address. If the address has an account, that person
gets the list at once; otherwise an invitation is emailed and the list appears when they sign up.

```mermaid
sequenceDiagram
  actor O as Owner
  participant W as web
  participant A as api
  O->>W: Share "Groceries" with sam@example.com
  W->>A: C1 POST /lists/{id}/shares {email}
  alt address has an account
    A-->>W: C1 201 {id, email, status: active}
    W-->>O: "Shared with sam@example.com"
  else no account yet
    A-->>W: C1 201 {id, email, status: invited}
    W-->>O: "Invitation sent to sam@example.com"
  else request fails
    A-->>W: C1 5xx
    W-->>O: "Could not share. Try again." (address kept)
  end
```

### X1 Share with someone who has an account
- given: Ana owns "Groceries"; sam@example.com has an account
- when: Ana shares "Groceries" with sam@example.com
- then: Ana sees "Shared with sam@example.com", and Sam sees "Groceries" under "Shared with me"
- verify: acceptance-check

### X2 Share with an address that has no account
- given: Ana owns "Groceries"; kim@example.com has no account
- when: Ana shares "Groceries" with kim@example.com
- then: Ana sees "Invitation sent to kim@example.com"; after Kim signs up, Kim sees "Groceries"
- verify: acceptance-check

### X3 Only the owner can share
- given: Sam is a guest on "Groceries"
- when: Sam tries to share "Groceries" with lee@example.com
- then: the list is not shared with lee@example.com
- verify: acceptance api

### E1 An owner can share any of their lists with anyone by email address
- examples: X1, X2
- covers: lists-cannot-be-shared#S1
- verify: acceptance-check

### E4 Only the owner of a list can share it
- examples: X3
- covers: lists-cannot-be-shared#S1
- verify: acceptance api

## To accept

### EA1 Invitation emails arrive within a few minutes
- on: the email provider
- if-wrong: invited people wait, or never see the invitation; the list still appears when they sign up

**Out of scope:** guests sharing further (not asked for; would need roles).

<!-- precise layer -->

## Contracts

### C1 api — Shares
- rev: 1
- a1: Every request carries a session; the API identifies the caller from it.
- g1: `POST /lists/{id}/shares {email}` by the list's owner creates one share and returns `201 {id, email, status}`, with `status` `active` when the email belongs to an account and `invited` otherwise.
- g2: The same request by anyone else returns `404` and creates nothing.
- g3: `GET /lists` returns the caller's own lists and the lists shared with the caller as `active`, each with `role: owner | guest`; no lists is `200 []`.
- a2: The email provider accepts a message for delivery.
- g4: When a share is created with status `invited`, one invitation email is sent to that address.
- g5: When an account is created for an invited address, its shares become `active`.

### C2 web — Share dialog and "Shared with me"
- rev: 1
- a1: Creating a share answers `201` with `status` `active` or `invited`, or an error status.
- a2: The list of lists marks each list with `role`.
- g1: The share dialog shows "Shared with <email>" for `active` and "Invitation sent to <email>" for `invited`.
- g2: Lists with `role: guest` appear under "Shared with me", with the owner's name.
- g3: On an error status, the dialog keeps the address and shows "Could not share. Try again."

## Composition
- E1 <= C1.g1, C1.g4, C1.g5, C2.g1, C2.g2
- E4 <= C1.g2
- C2.a1 <= C1.g1
- C2.a2 <= C1.g3
- C1.a1 <= auth.session-identifies-caller
- C1.a2 <= EA1
