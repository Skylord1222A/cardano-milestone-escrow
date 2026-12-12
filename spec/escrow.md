# Milestone escrow

A single escrow core, used for two flows: an individual client/freelancer
escrow and a DAO treasury/builder grant. Both are the same on-chain object — a
client locks funds for one milestone; a builder proves the milestone; only the
two addresses recorded at creation can ever receive the money.

On chain: [`on-chain/validators/escrow.ak`](../on-chain/validators/escrow.ak).
Off chain: [`off-chain/src/escrow.ts`](../off-chain/src/escrow.ts) (MeshJS
bindings), [`off-chain/src/guard.ts`](../off-chain/src/guard.ts) (AI proposal
guard), [`off-chain/src/demo.ts`](../off-chain/src/demo.ts) (devnet story),
[`off-chain/src/guard-demo.ts`](../off-chain/src/guard-demo.ts) (guard cases),
[`off-chain/src/server.ts`](../off-chain/src/server.ts) + `web/index.html` (one
page UI).

## Actors

- **Client** (DAO treasurer or individual client): locks the funds, approves or
  rejects the proof, signs releases and refunds.
- **Builder** (freelancer or grantee): submits the milestone proof.
- **Guardian**: co-signs releases above the large-release threshold and every
  backup release, and can freeze/unfreeze the escrow.
- **Payout addresses**: two, both recorded at creation and immutable. The
  **main** address receives ordinary releases. The **backup** address is the
  key-loss recovery path: a release there always needs the guardian and is
  recorded with a fixed public reason. They must be different wallets; the
  backup should use its own seed phrase so losing the main key does not lose
  the recovery address.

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
| `payout_address` | Address | main release destination |
| `backup_payout_address` | Address | recovery destination; must differ from the main one |
| `guardians` | List<VerificationKeyHash> | who can freeze / co-sign |
| `milestone` | ByteArray | milestone text |
| `locked` | Int | total lovelace locked |
| `large_release_threshold` | Int | fixed at `locked / 2` |
| `released` | Int | lovelace released so far |
| `frozen` | Bool | guardian freeze |
| `audit` | List<AuditEntry> | append-only log, newest first |

`AuditEntry { action, actor, amount, time, detail }`:

- `action`: `proof` | `release` | `release_backup` | `refund` | `freeze` | `unfreeze`;
- `actor`: the key hash that authorised the action (for `release_backup`, the
  guardian who co-signed);
- `amount`: lovelace moved (0 for non-money actions);
- `time`: the transaction's validity lower bound, POSIX ms;
- `detail`: proof link/text, the freeze/unfreeze/rejection reason, or the fixed
  backup-payout reason (UTF-8).

### Redeemer (`EscrowAction`)

- `SubmitProof { proof }` (0) — builder signs; proof appended to the audit log.
- `ApproveRelease { amount, proof }` (1) — client signs; pays `amount` to
  exactly one of `payout_address` or `backup_payout_address`, returns the rest
  to the script. Above `large_release_threshold` a guardian must also sign. A
  payment to `backup_payout_address` always needs the guardian, at any amount;
  the validator forces its audit entry to `release_backup` with the signing
  guardian as `actor` and the fixed detail `backup payout — main address lost`.
- `RejectAndRefund { reason }` (2) — client signs; the remaining lovelace goes
  to `client_address` and the escrow closes (no continuation output).
- `Freeze { reason }` (3) / `Unfreeze { reason }` (4) — a guardian signs; while
  frozen, releases and refunds are blocked.

The Aiken spend handler takes `(datum, action, own_ref, tx)`: the datum comes
from the input's inline datum, and the redeemer in the transaction carries only
the action. The off-chain encoder must keep that split.

## Rules enforced on every spend

- `locked > 0`, `large_release_threshold * 2 == locked`,
  `0 <= released <= locked`, and `payout_address != backup_payout_address` —
  re-checked so a tampered continuation datum cannot lower the threshold or
  collapse the two payout destinations.
- The continuation sits at the same script address with the expected datum
  (every field equal except `released`, `frozen` and `audit`) and holds exactly
  the expected lovelace — no value can be diverted.
- `ApproveRelease`:
  - client signature required;
  - `0 < amount <= locked - released`;
  - not frozen;
  - exactly one output pays exactly one of the two recorded payout addresses,
    neither more nor fewer, with exactly `amount`; any third address matches
    neither and fails;
  - a main-address release above `large_release_threshold` needs a guardian
    signature; a backup-address release always needs one;
  - a backup release's audit entry is forced to `release_backup`, `actor` = the
    signing guardian, `detail` = `backup payout — main address lost`;
  - the continuation holds `input lovelace - amount`.
- `RejectAndRefund`: client signature, not frozen, remaining > 0, one output
  pays `client_address` with exactly the input lovelace, and **no** output at
  the script (the escrow closes).
- `Freeze`/`Unfreeze`: one of the recorded guardians signs; the audit entry's
  `actor` is that guardian; the state flips.
- Any other action or script context fails.

## Invariants

1. **Payout immutability**: no path rewrites `payout_address` or
   `backup_payout_address`, and every release pays exactly one of them. A
   release to a third address fails on chain.
2. **Backup recovery is guarded and public**: the backup path exists so a lost
   main key does not strand the funds, but it cannot be used quietly — it
   always needs a guardian co-signature and always writes the fixed
   `release_backup` audit line with the signing guardian and the reason.
3. **No over-release**: `released + amount <= locked`.
4. **Threshold integrity**: the threshold is always half the locked amount;
   lowering it requires rewriting the datum, which the continuation equality
   rejects.
5. **Freeze is a full stop**: while frozen, neither release nor refund can pass.
6. **Append-only audit**: entries are only prepended; the actor, amount, time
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
- The datum codec serialises both `Address` fields as Plutus `Address` data, in
  the stdlib v4 shape (`Option<StakeCredential>` where `StakeCredential =
  Referenced<Credential>`), and decodes them back to bech32 with the network id.
- `createEscrow` requires a `backupPayoutAddress` and refuses one whose payment
  key matches the main address, so a base/enterprise variant of the same key
  cannot masquerade as a separate recovery wallet.
- `approveRelease` pays the main address by default; `payout: "backup"` pays
  the backup address, always co-signs with the guardian and writes the fixed
  `release_backup` entry. Attempt mode can build the under-signed backup
  transaction to show the ledger's refusal.
- The devnet demo's backup wallet is derived from its own mnemonic
  (`BACKUP_MNEMONIC`, generated into the gitignored `.env.local`), separate
  from the `MNEMONIC` that backs the main payout wallet.
- Negative demo cases pin execution units on the redeemer, which skips Mesh's
  local evaluation: the transaction is built and submitted, and the node's
  refusal (with a real transaction hash) is the evidence the rule holds.

## AI proposal guard (off-chain, advisory, fail-closed)

The guard is the app-level gate **before** `createEscrow`. It does not change the
validator and cannot move funds. Its only powers are `allow` (the proposal may
enter the escrow flow) and `lock` (the funds stay blocked pending human review).
`allow` is never a payout approval: the escrow's proof, guardian-co-sign and
fixed-payout-address rules still apply.

### Signals

Computed deterministically in code and also given to Gemini:

| signal | meaning |
| --- | --- |
| amount % of treasury | grant size relative to the DAO treasury |
| proposer == beneficiary | self-dealing |
| turnout % | share of governance power that voted |
| quorum margin | turnout minus quorum, in percentage points |
| timing | holiday submission, voting window under 24 h (rushed), under 6 h to vote end (last-minute) |
| milestone | present or absent, and concrete proof plan vs vague |

Gemini (`gemini-3.5-flash-lite`) returns a 0–100 risk score, a 0–100 confidence,
an `allow`/`lock` recommendation, and reasons. The key comes from
`GEMINI_API_KEY`, is sent in the `x-goog-api-key` header, and is never written,
logged or placed in a URL.

### Decision rules (enforced in code)

1. **Fail closed**: missing key, HTTP error, timeout, non-JSON body, malformed
   schema, or out-of-range score → `lock` with `failClosed = true`.
2. **Confidence**: below 80% → `lock`.
3. **Hard red flags** → `lock` even if the model recommends `allow`:
   - large amount (≥ 20% of the treasury) **and** low turnout (< 10%);
   - proposer == beneficiary;
   - quorum margin ≤ 2 percentage points;
   - no milestone.
4. **Model lock**: a `lock` recommendation is honored; the model can always
   lock. It can never approve a large payout by itself.
5. Otherwise → `allow`, which only permits funding an escrow.

### Human review and timelock

A locked proposal cannot fund until a guardian records an **approve** review
with a written reason (at least 8 characters) in the guard's append-only review
log, and the approval timelock elapses (24 h by default). A rejection keeps it
blocked. The review record includes the proposal, guardian, decision, written
reason, time, timelock end, model score/confidence, and hard-flag codes. The log
can be persisted as JSONL; without an audit path it is in-memory, so a
production caller must persist it.

An approved locked proposal still goes **into escrow first**, never directly to
the proposer: `createEscrow` fixes the payout addresses and locks the amount,
then release needs milestone proof, a guardian co-signature above the threshold,
and a recorded payout address. The validator does not enforce AI decisions or
proof-before-release ordering; those are app-level policy, so the funding and
release code must check `fundingStatus` and the audit log.

### Live cases

`just -f off-chain/Justfile guard-demo` on the Yaci devnet:

1. Bonk-style (30% of treasury, self-dealing, 2.9% turnout, 0.1-point margin,
   holiday/last-minute, no milestone) → **lock**, no escrow, guardian rejection
   recorded.
2. Small clean grant (1%, separate proposer/builder, concrete milestone) →
   **allow**, normal escrow and release/refund.
3. Large clean grant (22%, concrete milestone) → **allow into escrow** (the
   creation tx pays the script, not the proposer), proof, 130 ADA release
   refused without the guardian and released with the co-signature.

## Known v1 limits

- No on-chain AI judge and no voting: the guard is off-chain and advisory, so a
  caller must enforce its funding gate; the client/treasurer still decides, and
  the guardian is a human second key.
- The guard's review log is app-level; the escrow's public audit log is the
  on-chain datum. Persist the review log if it must survive the process.
- The chain can enforce that the two payout addresses differ, not that the
  backup is a different seed phrase. Using an independent phrase is an
  operational rule; the demo follows it (`BACKUP_MNEMONIC`).
- A release never closes the escrow by itself: a 0-lovelace continuation is
  below min-UTxO, so the last tranche is settled by a full release plus a
  refund, or left as dust. Closing happens via refund.
- One asset (lovelace); the script address is shared by all escrows.
