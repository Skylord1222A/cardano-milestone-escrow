# Milestone escrow

A single escrow core, used for two flows: an individual client/freelancer
escrow and a DAO treasury/builder grant. Both are the same on-chain object — a
client locks funds for one milestone; a builder proves the milestone; only the
address recorded at creation can ever receive the money.

On chain: [`on-chain/validators/escrow.ak`](../on-chain/validators/escrow.ak).
Off chain: [`off-chain/src/escrow.ts`](../off-chain/src/escrow.ts) (MeshJS
bindings), [`off-chain/src/demo.ts`](../off-chain/src/demo.ts) (devnet story),
[`off-chain/src/server.ts`](../off-chain/src/server.ts) + `web/index.html` (one
page UI).

## Actors

- **Client** (DAO treasurer or individual client): locks the funds, approves or
  rejects the proof, signs releases and refunds.
- **Builder** (freelancer or grantee): submits the milestone proof.
- **Guardian**: co-signs releases above the large-release threshold, and can
  freeze/unfreeze the escrow.
- **Payout address**: the builder's address, recorded at creation. It is the
  only address a release can pay.

## Assets

Lovelace only in v1. No tokens, no minting: the creation transaction is an
ordinary payment to the script with an inline datum, so no policy is involved.

## Validator

`milestone_escrow` (Plutus V3, unparameterised; the script address is read from
the spent input). One address hosts many escrows; the datum is per escrow.

### Datum (`EscrowDatum`)

| field | type | meaning |
| --- | --- | --- |
| `client` | VerificationKeyHash | who approves and refunds |
| `client_address` | Address | refund destination |
| `builder` | VerificationKeyHash | who submits proofs |
| `payout_address` | Address | the only release destination |
| `guardians` | List<VerificationKeyHash> | who can freeze / co-sign |
| `milestone` | ByteArray | milestone text |
| `locked` | Int | total lovelace locked |
| `large_release_threshold` | Int | fixed at `locked / 2` |
| `released` | Int | lovelace released so far |
| `frozen` | Bool | guardian freeze |
| `audit` | List<AuditEntry> | append-only log, newest first |

`AuditEntry { action, actor, amount, time, detail }`:

- `action`: `proof` | `release` | `refund` | `freeze` | `unfreeze`;
- `actor`: the key hash that authorised the action;
- `amount`: lovelace moved (0 for non-money actions);
- `time`: the transaction's validity lower bound, POSIX ms;
- `detail`: proof link/text or the freeze/unfreeze/rejection reason (UTF-8).

### Redeemer (`EscrowAction`)

- `SubmitProof { proof }` (0) — builder signs; proof appended to the audit log.
- `ApproveRelease { amount, proof }` (1) — client signs; pays `amount` to
  `payout_address`, returns the rest to the script. Above
  `large_release_threshold` a guardian must also sign.
- `RejectAndRefund { reason }` (2) — client signs; the remaining lovelace goes
  to `client_address` and the escrow closes (no continuation output).
- `Freeze { reason }` (3) / `Unfreeze { reason }` (4) — a guardian signs; while
  frozen, releases and refunds are blocked.

The Aiken spend handler takes `(datum, action, own_ref, tx)`: the datum comes
from the input's inline datum, and the redeemer in the transaction carries only
the action. The off-chain encoder must keep that split.

## Rules enforced on every spend

- `locked > 0`, `large_release_threshold * 2 == locked`,
  `0 <= released <= locked` — re-checked so a tampered continuation datum
  cannot lower the threshold.
- The continuation sits at the same script address with the expected datum
  (every field equal except `released`, `frozen` and `audit`) and holds exactly
  the expected lovelace — no value can be diverted.
- `ApproveRelease`:
  - client signature required;
  - `0 < amount <= locked - released`;
  - not frozen;
  - `amount <= large_release_threshold`, or a guardian signature;
  - exactly one output pays `payout_address`, with exactly `amount`;
  - the continuation holds `input lovelace - amount`.
- `RejectAndRefund`: client signature, not frozen, remaining > 0, one output
  pays `client_address` with exactly the input lovelace, and **no** output at
  the script (the escrow closes).
- `Freeze`/`Unfreeze`: one of the recorded guardians signs; the audit entry's
  `actor` is that guardian; the state flips.
- Any other action or script context fails.

## Invariants

1. **Payout immutability**: no path rewrites `payout_address`, and every
   release pays it. A release to any other address fails on chain.
2. **No over-release**: `released + amount <= locked`.
3. **Threshold integrity**: the threshold is always half the locked amount;
   lowering it requires rewriting the datum, which the continuation equality
   rejects.
4. **Freeze is a full stop**: while frozen, neither release nor refund can pass.
5. **Append-only audit**: entries are only prepended; the actor, amount, time
   and reason of every open-escrow action are recorded. The closing refund
   transaction is itself the final record (the datum disappears with it).

## Off-chain bindings (MeshJS)

- `EscrowContract` builds with Mesh's parts API. The fee payer is a devnet
  operator so a refund stays a single output at the client address (a
  client-paid refund would add change there and break the single-output rule).
- The audit time is made deterministic: the builder pins the transaction's
  validity lower bound to a slot just in the past, and writes
  `timeAt(network, slotAt(from, "up"))` into the datum, which is exactly the
  POSIX ms the validator reads.
- The datum codec serialises `Address` fields as Plutus `Address` data, in the
  stdlib v4 shape (`Option<StakeCredential>` where `StakeCredential =
  Referenced<Credential>`), and decodes them back to bech32 with the network id.
- Negative demo cases pin execution units on the redeemer, which skips Mesh's
  local evaluation: the transaction is built and submitted, and the node's
  refusal (with a real transaction hash) is the evidence the rule holds.

## Known v1 limits

- No AI judge and no voting: the client/treasurer decides, and the guardian is
  a human second key.
- A release never closes the escrow by itself: a 0-lovelace continuation is
  below min-UTxO, so the last tranche is settled by a full release plus a
  refund, or left as dust. Closing happens via refund.
- One asset (lovelace); the script address is shared by all escrows.
