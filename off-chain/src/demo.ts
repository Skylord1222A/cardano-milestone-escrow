/**
 * Live demo on the local Yaci devnet: a small builder receives a DAO grant,
 * locks it per milestone, proves milestone 1, gets paid, and a second,
 * deliberately vague milestone is rejected and refunded. A third escrow shows
 * the key-loss recovery path: the grant has a main and a backup payout
 * address, and only the backup path (guardian co-signed, publicly logged) can
 * pay the recovery wallet, which is derived from its own separate mnemonic.
 *
 * Every case prints its transaction hash. The refusal cases are real
 * transactions signed for a script they violate (frozen, missing guardian
 * co-signature, wrong payout address): the redeemer carries pinned execution
 * units, so Mesh builds and submits them anyway and the node's refusal comes
 * back — which is the evidence the rule holds on chain.
 *
 * Run from WSL (`just demo` or `npm run demo`): the toolchain and node_modules
 * are Linux builds.
 */
import { stringToHex } from "@meshsdk/core";
import {
  auditRows,
  BACKUP_RELEASE_REASON,
  EscrowContract,
  parseUtxoDatum,
  type EscrowState,
} from "./escrow.js";
import {
  ADA,
  ada,
  connectDevnet,
  devnetRole,
  fundDevnetRoles,
  lovelaceOf,
} from "./devnet.js";
import {
  waitForTx as waitOn,
  type ChainProvider,
} from "./node.js";

/** The script UTxO a transaction created for one milestone. */
async function stateInTx(
  provider: ChainProvider,
  scriptAddress: string,
  txHash: string,
  milestoneHex: string,
): Promise<EscrowState> {
  const utxos = await provider.fetchUTxOs(txHash);
  for (const utxo of utxos) {
    if (utxo.output.address !== scriptAddress) continue;
    if (utxo.output.plutusData === undefined) continue;
    const datum = parseUtxoDatum(utxo);
    if (datum.milestone === milestoneHex) {
      return { utxo, lovelace: lovelaceOf(utxo), datum };
    }
  }
  throw new Error(`no escrow output for this milestone in tx ${txHash}`);
}

async function expectPayment(
  provider: ChainProvider,
  txHash: string,
  address: string,
  amount: bigint,
): Promise<void> {
  const utxos = await provider.fetchAddressUTxOs(address);
  const paid = utxos.find(
    (u) => u.input.txHash === txHash && lovelaceOf(u) === amount,
  );
  if (paid === undefined) {
    throw new Error(`${ada(amount)} did not arrive at ${address} in ${txHash}`);
  }
}

/** Keep both ends of a long error: Mesh's preamble and the node's own reason. */
const short = (text: string | undefined, max = 420): string => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, 120);
  return `${head}…${t.slice(-(max - head.length - 1))}`;
};

function printAudit(state: EscrowState): void {
  for (const row of auditRows(state.datum)) {
    const actor = `${row.actor.slice(0, 10)}…${row.actor.slice(-4)}`;
    const when = new Date(row.time).toISOString().replace("T", " ").slice(0, 19);
    console.log(
      `  ${row.action.padEnd(8)} ${actor}  ${ada(row.amount).padStart(9)}  ${when} UTC  ${row.detail}`,
    );
  }
}

async function main(): Promise<void> {
  const devnet = await connectDevnet();
  const { provider, network } = devnet;

  const treasury = await devnetRole(devnet, "DAO treasurer (client)", 0);
  const builder = await devnetRole(devnet, "builder (grantee)", 1);
  const guardian = await devnetRole(devnet, "guardian", 2);
  const attacker = await devnetRole(devnet, "stranger", 3);
  const operator = await devnetRole(devnet, "operator (fee payer)", 4);
  // The recovery wallet is derived from a *separate mnemonic* (BACKUP_MNEMONIC
  // in .env.local), not another account of the demo phrase: losing the main
  // key must leave this one intact.
  const backup = await devnetRole(
    devnet,
    "builder backup wallet (separate phrase)",
    0,
    devnet.backupMnemonic,
  );

  const funding = await fundDevnetRoles(devnet, [
    treasury,
    builder,
    guardian,
    attacker,
    operator,
  ]);
  if (funding !== undefined) {
    console.log(`Funded the role wallets from the genesis key: ${funding}`);
  }

  const escrow = new EscrowContract({
    provider,
    network,
    payer: operator.wallet,
  });
  const script = escrow.getScripts();

  // An interrupted earlier run can leave an escrow open: refund the ones this
  // treasury owns so the demo always starts from a clean script.
  for (const leftover of await provider.fetchAddressUTxOs(script.address)) {
    if (leftover.output.plutusData === undefined) continue;
    let state: EscrowState;
    try {
      state = {
        utxo: leftover,
        lovelace: lovelaceOf(leftover),
        datum: parseUtxoDatum(leftover),
      };
    } catch {
      console.warn(
        `Skipping a leftover escrow at ${leftover.input.txHash}#${leftover.input.outputIndex}: its datum cannot be decoded.`,
      );
      continue;
    }
    if (state.datum.client !== treasury.pkh || state.datum.frozen) continue;
    const txHash = await escrow.rejectAndRefund({
      reason: "cleanup before a fresh demo run",
      client: treasury.wallet,
      state,
    });
    await waitOn(provider, txHash, treasury.address);
    console.log(`Refunded a leftover escrow (${ada(state.lovelace)}): ${txHash}`);
  }

  console.log("\nRoles");
  for (const r of [treasury, builder, guardian, attacker, operator, backup]) {
    console.log(`  ${r.name.padEnd(24)} ${r.address}`);
  }
  console.log(`  ${"escrow script".padEnd(24)} ${script.address}`);

  const rows: Array<{ label: string; tx: string; note: string }> = [];
  const record = (label: string, tx: string, note = ""): void => {
    rows.push({ label, tx, note });
    console.log(`\n• ${label}\n  tx ${tx}${note ? `\n  ${note}` : ""}`);
  };

  // ------------------------- escrow A: the happy path ------------------------
  const milestoneA = "DAO grant M1: on-chain metadata dashboard";
  const hexA = stringToHex(milestoneA);

  const createA = await escrow.createEscrow({
    clientWallet: treasury.wallet,
    builderPkh: builder.pkh,
    payoutAddress: builder.address,
    backupPayoutAddress: backup.address,
    guardians: [guardian.pkh],
    milestone: milestoneA,
    // 32 ADA keeps every continuation well above min-UTxO as the audit grows.
    locked: 32n * ADA,
  });
  await waitOn(provider, createA, script.address);
  let stateA = await stateInTx(provider, script.address, createA, hexA);
  record(
    "A1 lock: treasury locks 32 ADA (guardian co-sign above 16 ADA)",
    createA,
  );

  const proofA = await escrow.submitProof({
    proof: "ipfs://demo-grant/milestone-1-dashboard.pdf (build log in appendix)",
    builder: builder.wallet,
    state: stateA,
  });
  await waitOn(provider, proofA, script.address);
  stateA = await stateInTx(provider, script.address, proofA, hexA);
  record("A2 builder submits the milestone proof", proofA);

  const small = await escrow.approveRelease({
    amount: 5n * ADA,
    proof: "milestone 1 reviewed and approved",
    client: treasury.wallet,
    state: stateA,
  });
  await waitOn(provider, small.txHash, script.address);
  stateA = await stateInTx(provider, script.address, small.txHash, hexA);
  await expectPayment(provider, small.txHash, builder.address, 5n * ADA);
  record(
    "A3 good proof approved: 5 ADA released to the builder's payout address",
    small.txHash,
  );

  const largeBlocked = await escrow.approveRelease({
    amount: 17n * ADA,
    proof: "large tranche",
    client: treasury.wallet,
    state: stateA,
    attempt: true,
  });
  if (largeBlocked.rejected === undefined) {
    throw new Error(
      "expected the ledger to refuse a large release without a guardian",
    );
  }
  record(
    "A4 large release (17 ADA > 16) without the guardian: refused",
    largeBlocked.txHash,
    `ledger: ${short(largeBlocked.rejected)}`,
  );

  const large = await escrow.approveRelease({
    amount: 17n * ADA,
    proof: "large tranche, guardian co-signed",
    client: treasury.wallet,
    guardian: guardian.wallet,
    state: stateA,
  });
  await waitOn(provider, large.txHash, script.address);
  stateA = await stateInTx(provider, script.address, large.txHash, hexA);
  await expectPayment(provider, large.txHash, builder.address, 17n * ADA);
  record(
    "A5 same large release with the guardian co-signature: released",
    large.txHash,
  );

  const frozen = await escrow.freeze({
    reason: "payout address under review",
    guardian: guardian.wallet,
    state: stateA,
  });
  await waitOn(provider, frozen, script.address);
  stateA = await stateInTx(provider, script.address, frozen, hexA);
  record("A6 guardian freezes the escrow", frozen);

  const frozenBlocked = await escrow.approveRelease({
    amount: 1n * ADA,
    proof: "attempt while frozen",
    client: treasury.wallet,
    state: stateA,
    attempt: true,
  });
  if (frozenBlocked.rejected === undefined) {
    throw new Error("expected the ledger to refuse a release while frozen");
  }
  record(
    "A7 release while frozen: refused",
    frozenBlocked.txHash,
    `ledger: ${short(frozenBlocked.rejected)}`,
  );

  const unfrozen = await escrow.unfreeze({
    reason: "review cleared, address confirmed",
    guardian: guardian.wallet,
    state: stateA,
  });
  await waitOn(provider, unfrozen, script.address);
  stateA = await stateInTx(provider, script.address, unfrozen, hexA);
  record("A8 guardian unfreezes the escrow", unfrozen);

  const afterUnfreeze = await escrow.approveRelease({
    amount: 1n * ADA,
    proof: "tranche after review",
    client: treasury.wallet,
    state: stateA,
  });
  await waitOn(provider, afterUnfreeze.txHash, script.address);
  stateA = await stateInTx(
    provider,
    script.address,
    afterUnfreeze.txHash,
    hexA,
  );
  await expectPayment(provider, afterUnfreeze.txHash, builder.address, 1n * ADA);
  record("A9 release after unfreeze: released", afterUnfreeze.txHash);

  // -------------------- escrow B: forged proof and refund --------------------
  const milestoneB = "DAO grant M2: CLI prototype (artifact required)";
  const hexB = stringToHex(milestoneB);

  const createB = await escrow.createEscrow({
    clientWallet: treasury.wallet,
    builderPkh: builder.pkh,
    payoutAddress: builder.address,
    backupPayoutAddress: backup.address,
    guardians: [guardian.pkh],
    milestone: milestoneB,
    locked: 10n * ADA,
  });
  await waitOn(provider, createB, script.address);
  let stateB = await stateInTx(provider, script.address, createB, hexB);
  record("B1 lock: treasury locks 10 ADA for milestone 2", createB);

  const proofB = await escrow.submitProof({
    proof: "done, trust me",
    builder: builder.wallet,
    state: stateB,
  });
  await waitOn(provider, proofB, script.address);
  stateB = await stateInTx(provider, script.address, proofB, hexB);
  record("B2 vague 'proof' submitted (no artifact link)", proofB);

  const wrongAddress = await escrow.approveRelease({
    amount: 1n * ADA,
    proof: "vague proof",
    client: treasury.wallet,
    state: stateB,
    payTo: attacker.address,
    attempt: true,
  });
  if (wrongAddress.rejected === undefined) {
    throw new Error(
      "expected the ledger to refuse a release to another address",
    );
  }
  record(
    "B3 release to a different (stranger) address: refused",
    wrongAddress.txHash,
    `ledger: ${short(wrongAddress.rejected)}`,
  );

  const refund = await escrow.rejectAndRefund({
    reason: "proof has no artifact link; milestone not accepted",
    client: treasury.wallet,
    state: stateB,
  });
  await waitOn(provider, refund, treasury.address);
  await expectPayment(provider, refund, treasury.address, 10n * ADA);
  const leftover = (await provider.fetchAddressUTxOs(script.address)).filter(
    (u) => {
      if (u.output.plutusData === undefined) return false;
      try {
        return parseUtxoDatum(u).milestone === hexB;
      } catch {
        return false; // a datum from an older, incompatible run
      }
    },
  );
  if (leftover.length > 0) {
    throw new Error("escrow B still holds an output after the refund");
  }
  record("B4 proof rejected: 10 ADA refunded, escrow closed", refund);

  // ------------- escrow C: main + backup payout (key-loss recovery) ----------
  const milestoneC = "DAO grant M3: recovery path (main and backup payout)";
  const hexC = stringToHex(milestoneC);

  const createC = await escrow.createEscrow({
    clientWallet: treasury.wallet,
    builderPkh: builder.pkh,
    payoutAddress: builder.address,
    backupPayoutAddress: backup.address,
    guardians: [guardian.pkh],
    milestone: milestoneC,
    locked: 24n * ADA,
  });
  await waitOn(provider, createC, script.address);
  let stateC = await stateInTx(provider, script.address, createC, hexC);
  record(
    "C1 lock: main payout = builder wallet, backup payout = separate backup wallet (24 ADA)",
    createC,
    `backup address ${backup.address}`,
  );

  const mainRelease = await escrow.approveRelease({
    amount: 5n * ADA,
    proof: "milestone 1 approved; ordinary payout to the main address",
    client: treasury.wallet,
    state: stateC,
  });
  await waitOn(provider, mainRelease.txHash, script.address);
  stateC = await stateInTx(provider, script.address, mainRelease.txHash, hexC);
  await expectPayment(provider, mainRelease.txHash, builder.address, 5n * ADA);
  record(
    "C2 release to the main address without the guardian (5 ADA < 12 ADA threshold): released",
    mainRelease.txHash,
  );

  const backupBlocked = await escrow.approveRelease({
    amount: 4n * ADA,
    proof: "backup payout attempt without the guardian",
    client: treasury.wallet,
    payout: "backup",
    state: stateC,
    attempt: true,
  });
  if (backupBlocked.rejected === undefined) {
    throw new Error(
      "expected the ledger to refuse a backup release without a guardian",
    );
  }
  record(
    "C3 backup release (4 ADA, below the threshold) without the guardian: refused",
    backupBlocked.txHash,
    `ledger: ${short(backupBlocked.rejected)}`,
  );

  const backupRelease = await escrow.approveRelease({
    amount: 4n * ADA,
    proof: "the validator forces the backup audit reason",
    client: treasury.wallet,
    guardian: guardian.wallet,
    payout: "backup",
    state: stateC,
  });
  await waitOn(provider, backupRelease.txHash, script.address);
  stateC = await stateInTx(
    provider,
    script.address,
    backupRelease.txHash,
    hexC,
  );
  await expectPayment(provider, backupRelease.txHash, backup.address, 4n * ADA);
  const backupEntry = auditRows(stateC.datum)[0]!;
  if (
    backupEntry.action !== "release_backup" ||
    backupEntry.detail !== BACKUP_RELEASE_REASON
  ) {
    throw new Error(
      `backup payout is not logged as required: ${backupEntry.action} / ${backupEntry.detail}`,
    );
  }
  record(
    "C4 same backup release with the guardian co-signature: released and logged",
    backupRelease.txHash,
    `audit: ${backupEntry.action} · guardian ${backupEntry.actor.slice(0, 10)}… · "${backupEntry.detail}"`,
  );

  const thirdAddress = await escrow.approveRelease({
    amount: 1n * ADA,
    proof: "third-address attempt",
    client: treasury.wallet,
    state: stateC,
    payTo: attacker.address,
    attempt: true,
  });
  if (thirdAddress.rejected === undefined) {
    throw new Error(
      "expected the ledger to refuse a release to a third address",
    );
  }
  record(
    "C5 release to a third (stranger) address, neither main nor backup: refused",
    thirdAddress.txHash,
    `ledger: ${short(thirdAddress.rejected)}`,
  );

  // ------------------------------ audit log ---------------------------------
  console.log("\nEscrow A audit log, as locked in the datum (newest first):");
  printAudit(stateA);

  console.log("\nEscrow B audit log before the closing refund:");
  printAudit(stateB);

  console.log("\nEscrow C audit log (main + backup payout, newest first):");
  printAudit(stateC);

  console.log("\n================ demo transactions ================");
  for (const row of rows) {
    console.log(`${row.label}\n  ${row.tx}`);
    if (row.note) console.log(`  ${row.note}`);
  }
  console.log(
    `\nEscrow A is still open with ${ada(stateA.lovelace)} locked (what remains after A9).`,
  );
  console.log(
    `Escrow C is still open with ${ada(stateC.lovelace)} locked; the 4 ADA backup payout is in the separate backup wallet.`,
  );
}

main().catch((err) => {
  console.error("\nDemo failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
