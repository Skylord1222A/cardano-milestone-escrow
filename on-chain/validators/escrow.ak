use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Address}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}

// Milestone escrow core — one validator serving two flows (an individual
// client/freelancer escrow and a DAO treasury/builder grant) because both are
// the same on-chain object: a client locks funds for a milestone, a builder
// proves the milestone, and only the recorded payout address can ever receive
// the money.
//
// The creation transaction is an ordinary payment to this script with an
// inline `EscrowDatum`, so no minting policy is involved. Everything that must
// stay fixed is re-checked on EVERY spend by comparing the continuation datum
// field by field:
//   • client, client address, builder, main and backup payout addresses,
//     guardian set, milestone text, total locked amount, and the large-release
//     threshold.
// Only `released`, `frozen` and the append-only `audit` list may change, and
// only along the paths below. Both payout addresses are therefore immutable:
// a release must pay one of them, and no path rewrites either.
//
// Rules (v1 — no AI judge, no voting):
//   • SubmitProof: builder signs; proof text/link appended to the audit log.
//   • ApproveRelease: client signs; `amount` <= remaining; pays `amount` to
//     exactly one of the two recorded addresses and returns the rest to this
//     script. Releases above `large_release_threshold` (locked / 2, fixed at
//     creation and enforced everywhere) need a guardian co-signature. A
//     release to the backup address needs a guardian co-signature at ANY
//     amount, and its audit entry is forced to action "release_backup" with
//     actor = the signing guardian and detail = the fixed reason below, so a
//     backup payout cannot be recorded as an ordinary release or hidden.
//   • RejectAndRefund: client signs; remaining funds go to the client address
//     and the escrow closes. The refund transaction itself is the closing
//     audit record; the open escrow's audit log lives in its datum.
//   • Freeze / Unfreeze: a guardian signs; while frozen both release and
//     refund are blocked, so a guardian can hold the escrow until they lift it.
//   • Every open-escrow action appends an audit entry recording actor key
//     hash, amount, validity-lower-bound time (POSIX ms) and proof/reason text.
//
// Contracts-library pattern: the datum/redeemer are typed records, fields are
// fixed by explicit equality (not by trusting the redeemer), and the script
// address is read from the spent input instead of being parameterised.

// ------------------------------- TYPES ---------------------------------------
// ------------------------------------------------------------------------------

/// One audit-log line. `actor` is the key hash that authorized the action
/// (client, builder, or the signing guardian); `detail` is the proof link/text
/// or the freeze/unfreeze reason, as UTF-8 bytes.
pub type AuditEntry {
  action: ByteArray,
  actor: ByteArray,
  amount: Int,
  time: Int,
  detail: ByteArray,
}

pub type EscrowDatum {
  client: VerificationKeyHash,
  client_address: Address,
  builder: VerificationKeyHash,
  payout_address: Address,
  backup_payout_address: Address,
  guardians: List<VerificationKeyHash>,
  milestone: ByteArray,
  locked: Int,
  large_release_threshold: Int,
  released: Int,
  frozen: Bool,
  audit: List<AuditEntry>,
}

pub type EscrowAction {
  SubmitProof { proof: ByteArray }
  ApproveRelease { amount: Int, proof: ByteArray }
  RejectAndRefund { reason: ByteArray }
  Freeze { reason: ByteArray }
  Unfreeze { reason: ByteArray }
}

// ------------------------------ HELPERS ---------------------------------------
// ------------------------------------------------------------------------------

/// The audit detail every backup payout carries. The validator builds the
/// continuation datum itself, so this exact text is part of the accepted
/// transaction: a backup payout cannot be recorded with a different reason.
const backup_release_reason = "backup payout — main address lost"

/// POSIX ms from the transaction's validity lower bound; a script that needs a
/// timestamp must not accept an open lower bound.
fn tx_time(tx: Transaction) -> Int {
  expect interval.Finite(now) = tx.validity_range.lower_bound.bound_type
  now
}

/// The first guardian that signed this transaction, if any.
fn signer_from_guardians(
  guardians: List<VerificationKeyHash>,
  extra_signatories: List<VerificationKeyHash>,
) -> Option<VerificationKeyHash> {
  list.find(guardians, fn(guardian) { list.has(extra_signatories, guardian) })
}

/// The single output paying `address`, or `fail` if there is not exactly one.
fn only_output_at(outputs: List<Output>, address: Address) -> Output {
  expect [found] = list.filter(outputs, fn(output) { output.address == address })
  found
}

fn next_datum(
  datum: EscrowDatum,
  released: Int,
  frozen: Bool,
  entry: AuditEntry,
) -> EscrowDatum {
  EscrowDatum {
    ..datum,
    released,
    frozen,
    audit: [entry, ..datum.audit],
  }
}

/// The continuation must sit at the same script address, carry the expected
/// datum, and hold exactly `lovelace` — so no value can be diverted.
fn expect_continuation(
  continuation: Output,
  datum: EscrowDatum,
  lovelace: Int,
) -> Bool {
  expect InlineDatum(raw) = continuation.datum
  expect actual: EscrowDatum = raw
  actual == datum && assets.lovelace_of(continuation.value) == lovelace
}

// ------------------------------ VALIDATOR -------------------------------------
// ------------------------------------------------------------------------------

validator milestone_escrow {
  spend(
    datum: Option<EscrowDatum>,
    action: EscrowAction,
    input_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(escrow) = datum
    // Creation-time invariants, re-asserted on every spend: the threshold is
    // half of the total, the released amount never exceeds it, and the backup
    // payout is a different address from the main one so exactly one of the
    // two can ever pay a release.
    expect escrow.locked > 0
    expect escrow.large_release_threshold * 2 == escrow.locked
    expect escrow.released >= 0 && escrow.released <= escrow.locked
    expect escrow.payout_address != escrow.backup_payout_address

    expect Some(spent) =
      list.find(tx.inputs, fn(input) { input.output_reference == input_ref })
    let script_address = spent.output.address
    let input_lovelace = assets.lovelace_of(spent.output.value)
    let now = tx_time(tx)
    let signed = tx.extra_signatories
    let remaining = escrow.locked - escrow.released

    when action is {
      SubmitProof { proof } -> {
        expect list.has(signed, escrow.builder)
        let entry =
          AuditEntry {
            action: "proof",
            actor: escrow.builder,
            amount: 0,
            time: now,
            detail: proof,
          }
        expect_continuation(
          only_output_at(tx.outputs, script_address),
          next_datum(escrow, escrow.released, escrow.frozen, entry),
          input_lovelace,
        )
      }
      ApproveRelease { amount, proof } -> {
        expect list.has(signed, escrow.client)
        expect !escrow.frozen
        expect amount > 0 && amount <= remaining
        let main_payouts =
          list.filter(tx.outputs, fn(output) { output.address == escrow.payout_address })
        let backup_payouts =
          list.filter(tx.outputs, fn(output) {
            output.address == escrow.backup_payout_address
          })
        // Exactly one release output, and it pays one of the two recorded
        // addresses. A third address matches neither list, so it fails here.
        expect 1 == list.length(main_payouts) + list.length(backup_payouts)
        let is_backup = list.is_empty(main_payouts)
        expect [payout] = if is_backup { backup_payouts } else { main_payouts }
        expect assets.lovelace_of(payout.value) == amount
        let entry =
          if is_backup {
            // The recovery path always needs the guardian: the client cannot
            // redirect a grant on their own. The log line names that guardian
            // and the fixed reason, so the backup payout is visible.
            expect Some(guardian) =
              signer_from_guardians(escrow.guardians, signed)
            AuditEntry {
              action: "release_backup",
              actor: guardian,
              amount,
              time: now,
              detail: backup_release_reason,
            }
          } else {
            expect
              amount <= escrow.large_release_threshold ||
                list.any(escrow.guardians, fn(guardian) { list.has(signed, guardian) })
            AuditEntry {
              action: "release",
              actor: escrow.client,
              amount,
              time: now,
              detail: proof,
            }
          }
        expect_continuation(
          only_output_at(tx.outputs, script_address),
          next_datum(escrow, escrow.released + amount, escrow.frozen, entry),
          input_lovelace - amount,
        )
      }
      RejectAndRefund { reason: _ } -> {
        expect list.has(signed, escrow.client)
        expect !escrow.frozen
        expect remaining > 0
        let refund = only_output_at(tx.outputs, escrow.client_address)
        expect assets.lovelace_of(refund.value) == input_lovelace
        // The refund closes the escrow: no continuation output at the script.
        expect
          [] == list.filter(tx.outputs, fn(output) { output.address == script_address })
        True
      }
      Freeze { reason } -> {
        expect !escrow.frozen
        expect Some(guardian) = signer_from_guardians(escrow.guardians, signed)
        let entry =
          AuditEntry {
            action: "freeze",
            actor: guardian,
            amount: 0,
            time: now,
            detail: reason,
          }
        expect_continuation(
          only_output_at(tx.outputs, script_address),
          next_datum(escrow, escrow.released, True, entry),
          input_lovelace,
        )
      }
      Unfreeze { reason } -> {
        expect escrow.frozen
        expect Some(guardian) = signer_from_guardians(escrow.guardians, signed)
        let entry =
          AuditEntry {
            action: "unfreeze",
            actor: guardian,
            amount: 0,
            time: now,
            detail: reason,
          }
        expect_continuation(
          only_output_at(tx.outputs, script_address),
          next_datum(escrow, escrow.released, False, entry),
          input_lovelace,
        )
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const client_vkh = #"01010101010101010101010101010101010101010101010101010101"

const builder_vkh = #"02020202020202020202020202020202020202020202020202020202"

const guardian_vkh = #"03030303030303030303030303030303030303030303030303030303"

const stranger_vkh = #"04040404040404040404040404040404040404040404040404040404"

const backup_vkh = #"05050505050505050505050505050505050505050505050505050505"

const test_script = #"09090909090909090909090909090909090909090909090909090909"

fn script_address() -> Address {
  address.from_script(test_script)
}

fn client_address() -> Address {
  address.from_verification_key(client_vkh)
}

fn payout_address() -> Address {
  address.from_verification_key(builder_vkh)
}

fn backup_address() -> Address {
  address.from_verification_key(backup_vkh)
}

fn stranger_address() -> Address {
  address.from_verification_key(stranger_vkh)
}

fn escrow_datum() -> EscrowDatum {
  EscrowDatum {
    client: client_vkh,
    client_address: client_address(),
    builder: builder_vkh,
    payout_address: payout_address(),
    backup_payout_address: backup_address(),
    guardians: [guardian_vkh],
    milestone: "milestone-1: demo shipped",
    locked: 100_000_000,
    large_release_threshold: 50_000_000,
    released: 0,
    frozen: False,
    audit: [],
  }
}

fn output_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000001",
    output_index: 0,
  }
}

fn tx_with(
  datum: EscrowDatum,
  lovelace: Int,
  outputs: List<Output>,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: output_ref(),
        output: Output {
          address: script_address(),
          value: assets.from_lovelace(lovelace),
          datum: InlineDatum(datum),
          reference_script: None,
        },
      },
    ],
    outputs,
    extra_signatories: signers,
    validity_range: interval.between(1_700_000_000_000, 1_700_000_060_000),
  }
}

fn pay(address: Address, lovelace: Int) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn keep(address: Address, datum: EscrowDatum, lovelace: Int) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn expected_datum(
  datum: EscrowDatum,
  released: Int,
  frozen: Bool,
  entry: AuditEntry,
) -> EscrowDatum {
  EscrowDatum {
    ..datum,
    released,
    frozen,
    audit: [entry, ..datum.audit],
  }
}

fn entry(
  action: ByteArray,
  actor: ByteArray,
  amount: Int,
  detail: ByteArray,
) -> AuditEntry {
  AuditEntry { action, actor, amount, time: 1_700_000_000_000, detail }
}

fn run(
  datum: EscrowDatum,
  _lovelace: Int,
  action: EscrowAction,
  tx: Transaction,
) -> Bool {
  milestone_escrow.spend(Some(datum), action, output_ref(), tx)
}

test release_below_threshold_pays_payout() {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      10_000_000,
      False,
      entry("release", client_vkh, 10_000_000, "proof-1"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(payout_address(), 10_000_000), keep(script_address(), next, 90_000_000)],
      [client_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test release_to_other_address_fails() fail {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      10_000_000,
      False,
      entry("release", client_vkh, 10_000_000, "proof-1"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [
        pay(stranger_address(), 10_000_000),
        keep(script_address(), next, 90_000_000),
      ],
      [client_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test large_release_without_guardian_fails() fail {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      60_000_000,
      False,
      entry("release", client_vkh, 60_000_000, "proof-1"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(payout_address(), 60_000_000), keep(script_address(), next, 40_000_000)],
      [client_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 60_000_000, proof: "proof-1" },
    tx,
  )
}

test large_release_with_guardian_succeeds() {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      60_000_000,
      False,
      entry("release", client_vkh, 60_000_000, "proof-1"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(payout_address(), 60_000_000), keep(script_address(), next, 40_000_000)],
      [client_vkh, guardian_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 60_000_000, proof: "proof-1" },
    tx,
  )
}

test backup_release_without_guardian_fails() fail {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      10_000_000,
      False,
      entry(
        "release_backup",
        guardian_vkh,
        10_000_000,
        "backup payout — main address lost",
      ),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(backup_address(), 10_000_000), keep(script_address(), next, 90_000_000)],
      [client_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test backup_release_with_guardian_succeeds() {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      10_000_000,
      False,
      entry(
        "release_backup",
        guardian_vkh,
        10_000_000,
        "backup payout — main address lost",
      ),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(backup_address(), 10_000_000), keep(script_address(), next, 90_000_000)],
      [client_vkh, guardian_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test backup_release_with_wrong_reason_fails() fail {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      10_000_000,
      False,
      entry(
        "release_backup",
        guardian_vkh,
        10_000_000,
        "main address lost, trust me",
      ),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(backup_address(), 10_000_000), keep(script_address(), next, 90_000_000)],
      [client_vkh, guardian_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test backup_release_logged_as_ordinary_release_fails() fail {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      10_000_000,
      False,
      entry(
        "release",
        guardian_vkh,
        10_000_000,
        "backup payout — main address lost",
      ),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(backup_address(), 10_000_000), keep(script_address(), next, 90_000_000)],
      [client_vkh, guardian_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test main_and_backup_addresses_must_differ() fail {
  let datum =
    EscrowDatum { ..escrow_datum(), backup_payout_address: payout_address() }
  let tx = tx_with(datum, 100_000_000, [], [guardian_vkh])
  run(datum, 100_000_000, Freeze { reason: "audit" }, tx)
}

test release_when_frozen_fails() fail {
  let datum = EscrowDatum { ..escrow_datum(), frozen: True }
  let tx =
    tx_with(
      datum,
      100_000_000,
      [
        pay(payout_address(), 10_000_000),
        keep(script_address(), escrow_datum(), 90_000_000),
      ],
      [client_vkh],
    )
  run(
    datum,
    100_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test release_above_remaining_fails() fail {
  let datum = EscrowDatum { ..escrow_datum(), released: 95_000_000 }
  let tx =
    tx_with(
      datum,
      5_000_000,
      [pay(payout_address(), 10_000_000), keep(script_address(), datum, 0)],
      [client_vkh],
    )
  run(
    datum,
    5_000_000,
    ApproveRelease { amount: 10_000_000, proof: "proof-1" },
    tx,
  )
}

test tampered_threshold_fails() fail {
  let datum = EscrowDatum { ..escrow_datum(), large_release_threshold: 40_000_000 }
  let tx = tx_with(datum, 100_000_000, [], [client_vkh])
  run(datum, 100_000_000, Freeze { reason: "audit" }, tx)
}

test builder_submits_proof() {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      0,
      False,
      entry("proof", builder_vkh, 0, "ipfs://demo-proof"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [keep(script_address(), next, 100_000_000)],
      [builder_vkh],
    )
  run(datum, 100_000_000, SubmitProof { proof: "ipfs://demo-proof" }, tx)
}

test proof_by_stranger_fails() fail {
  let datum = escrow_datum()
  let tx =
    tx_with(
      datum,
      100_000_000,
      [keep(script_address(), datum, 100_000_000)],
      [stranger_vkh],
    )
  run(datum, 100_000_000, SubmitProof { proof: "ipfs://demo-proof" }, tx)
}

test client_refunds_remaining() {
  let datum = escrow_datum()
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(client_address(), 100_000_000)],
      [client_vkh],
    )
  run(datum, 100_000_000, RejectAndRefund { reason: "vague proof" }, tx)
}

test refund_when_frozen_fails() fail {
  let datum = EscrowDatum { ..escrow_datum(), frozen: True }
  let tx =
    tx_with(
      datum,
      100_000_000,
      [pay(client_address(), 100_000_000)],
      [client_vkh],
    )
  run(datum, 100_000_000, RejectAndRefund { reason: "vague proof" }, tx)
}

test guardian_freezes_and_audit_records_it() {
  let datum = escrow_datum()
  let next =
    expected_datum(
      datum,
      0,
      True,
      entry("freeze", guardian_vkh, 0, "under review"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [keep(script_address(), next, 100_000_000)],
      [guardian_vkh],
    )
  run(datum, 100_000_000, Freeze { reason: "under review" }, tx)
}

test non_guardian_cannot_freeze() fail {
  let datum = escrow_datum()
  let tx =
    tx_with(
      datum,
      100_000_000,
      [keep(script_address(), escrow_datum(), 100_000_000)],
      [client_vkh],
    )
  run(datum, 100_000_000, Freeze { reason: "under review" }, tx)
}

test guardian_unfreezes() {
  let datum = EscrowDatum { ..escrow_datum(), frozen: True }
  let next =
    expected_datum(
      datum,
      0,
      False,
      entry("unfreeze", guardian_vkh, 0, "cleared"),
    )
  let tx =
    tx_with(
      datum,
      100_000_000,
      [keep(script_address(), next, 100_000_000)],
      [guardian_vkh],
    )
  run(datum, 100_000_000, Unfreeze { reason: "cleared" }, tx)
}
