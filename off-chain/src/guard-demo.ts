/**
 * Live AI-proposal-guard story on the local Yaci devnet.
 *
 * Three proposals, scored by Gemini (gemini-3.5-flash-lite) before any escrow
 * can be funded:
 *
 *   1. Bonk-style: ~30% of the treasury, proposer == beneficiary, 2.9% turnout,
 *      quorum cleared by 0.1 points, holiday/last-minute timing, no milestone.
 *      The guard must LOCK it; no escrow is created, no money moves, and the
 *      guardian's written rejection is recorded in the review log.
 *   2. Small clean grant: 0.5% of the treasury, separate proposer and builder,
 *      35% turnout, a concrete milestone and proof plan. The guard ALLOWS it,
 *      then the normal escrow flow runs: 5 ADA locked, proof submitted, 2 ADA
 *      released below the guardian threshold, the rest refunded.
 *   3. Large clean grant: 22% of the treasury, separate proposer and builder,
 *      42% turnout, concrete milestone. The guard ALLOWS it to ENTER escrow —
 *      the creation transaction pays the script, not the proposer. Proof is
 *      submitted, then a 130 ADA release above the 110 ADA threshold is
 *      refused without the guardian and succeeds with the guardian co-sign.
 *
 * The API key is read from GEMINI_API_KEY by the guard; it is never printed,
 * logged or placed in a URL. Without a key every case locks fail-closed, so
 * the clean cases would fail loudly rather than pass silently.
 *
 * Run from WSL (`just guard-demo`): the toolchain and node_modules are Linux
 * builds. Bridge the key without putting it on the command line, e.g. from
 * PowerShell:  wsl.exe -d Ubuntu -- bash -lc 'just guard-demo'  with
 * WSLENV=GEMINI_API_KEY set in the Windows environment.
 */
import { stringToHex } from "@meshsdk/core";
import {
  auditRows,
  EscrowContract,
  parseUtxoDatum,
  type EscrowState,
} from "./escrow.js";
import {
  ProposalGuard,
  type GuardDecision,
  type Proposal,
} from "./guard.js";
import {
  ADA,
  ada,
  connectDevnet,
  devnetRole,
  fundDevnetRoles,
  lovelaceOf,
} from "./devnet.js";
import { waitForTx, type ChainProvider } from "./node.js";

const TREASURY_LOVELACE = 1_000n * ADA;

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

const short = (text: string | undefined, max = 420): string => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, 120);
  return `${head}…${t.slice(-(max - head.length - 1))}`;
};

function printDecision(label: string, proposal: Proposal, decision: GuardDecision): void {
  const s = decision.signals;
  console.log(`\n• ${label}`);
  console.log(`  proposal ${proposal.id} — ${proposal.title}`);
  console.log(
    `  amount ${ada(proposal.amountLovelace)} = ${s?.amountPctOfTreasury ?? "?"}% of the ${ada(TREASURY_LOVELACE)} treasury`,
  );
  console.log(
    `  Gemini ${decision.model}: risk ${decision.riskScore ?? "n/a"}/100, confidence ${decision.confidence ?? "n/a"}%, recommendation ${decision.recommendation ?? "n/a"}`,
  );
  if (s !== null) {
    console.log(
      `  signals: self-dealing=${s.selfDealing}, turnout=${s.turnoutPct}% (quorum ${s.quorumPct}%, margin ${s.quorumMarginPct}),`,
    );
    console.log(
      `           holiday=${s.submittedOnHoliday}, window=${s.votingWindowHours}h, to-vote-end=${s.hoursToVoteEnd}h,`,
    );
    console.log(
      `           milestone=${s.hasMilestone ? "present" : "absent"}, concrete=${s.milestoneConcrete}`,
    );
  }
  for (const flag of decision.hardFlags) {
    console.log(`  HARD FLAG ${flag.code}: ${flag.detail}`);
  }
  console.log(
    `  DECISION: ${decision.decision.toUpperCase()}${decision.failClosed ? " (fail-closed)" : ""}`,
  );
  for (const reason of decision.reasons) console.log(`    - ${reason}`);
}

async function main(): Promise<void> {
  const keyPresent = (process.env.GEMINI_API_KEY ?? "").trim().length > 0;
  if (!keyPresent) {
    console.warn(
      "GEMINI_API_KEY is not set in this shell: every proposal will lock fail-closed. " +
        "Re-run with the key in the environment to exercise the allow cases.",
    );
  }

  const devnet = await connectDevnet();
  const { provider, network } = devnet;

  const treasury = await devnetRole(devnet, "DAO treasurer (client)", 0);
  const builder = await devnetRole(devnet, "builder (grantee)", 1);
  const guardian = await devnetRole(devnet, "guardian", 2);
  const proposer = await devnetRole(devnet, "dao member (proposer)", 3);
  const operator = await devnetRole(devnet, "operator (fee payer)", 4);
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
  const guard = new ProposalGuard();

  // An interrupted or earlier run can leave escrows open at the shared script
  // address; refund the ones this treasury owns so the run starts clean.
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
      reason: "cleanup before a fresh guard-demo run",
      client: treasury.wallet,
      state,
    });
    await waitForTx(provider, txHash, treasury.address);
    console.log(`Refunded a leftover escrow (${ada(state.lovelace)}): ${txHash}`);
  }

  console.log("\nRoles");
  for (const r of [treasury, builder, guardian, proposer, operator, backup]) {
    console.log(`  ${r.name.padEnd(36)} ${r.address}`);
  }
  console.log(`  ${"escrow script".padEnd(36)} ${script.address}`);
  console.log(
    keyPresent
      ? `  ${"Gemini key".padEnd(36)} present in the environment (not printed)`
      : `  ${"Gemini key".padEnd(36)} MISSING`,
  );

  const rows: Array<{ label: string; tx: string; note: string }> = [];
  const record = (label: string, tx: string, note = ""): void => {
    rows.push({ label, tx, note });
    console.log(`\n  tx ${tx}${note ? `\n  ${note}` : ""}`);
  };

  // ------------------------- case 1: Bonk-style lock -------------------------
  const bonk: Proposal = {
    id: "BONK-2026-07",
    title: "Ecosystem growth grant, allocated at the team's discretion",
    description:
      "Funds will be allocated at the team's discretion to accelerate ecosystem growth. No milestone is attached.",
    amountLovelace: 300n * ADA,
    treasuryLovelace: TREASURY_LOVELACE,
    proposer: builder.address,
    beneficiary: builder.address,
    turnoutPct: 2.9,
    quorumPct: 2.8,
    timing: {
      submittedOnHoliday: true,
      votingWindowHours: 18,
      hoursToVoteEnd: 1.5,
    },
    milestone: null,
  };

  const bonkDecision = await guard.assess(bonk);
  printDecision("case 1 — Bonk-style proposal", bonk, bonkDecision);

  if (bonkDecision.decision !== "lock") {
    throw new Error("the guard must lock the Bonk-style proposal");
  }
  const bonkBefore = guard.fundingStatus(bonkDecision);
  if (bonkBefore.allowed) {
    throw new Error("a locked proposal must not be allowed to fund an escrow");
  }
  console.log(`  funding gate: BLOCKED — ${bonkBefore.reason}`);
  console.log(
    "  no escrow creation transaction was built: the proposal never reached createEscrow",
  );

  const review = await guard.reviewLock({
    decision: bonkDecision,
    guardian: guardian.pkh,
    reason:
      "Reviewed the proposal: the proposer is the beneficiary, turnout was 2.9% against a 2.8% quorum, the amount is 30% of the treasury, and there is no milestone. The proposal is rejected and the funds stay locked.",
    review: "reject",
  });
  console.log(
    `  guardian review recorded in the append-only review log: ${review.decision} at ${review.reviewedAt} — "${review.reason}"`,
  );
  const bonkAfter = guard.fundingStatus(bonkDecision);
  if (bonkAfter.allowed) {
    throw new Error("a rejected guardian review must not unlock funding");
  }
  console.log(`  funding gate after review: BLOCKED — ${bonkAfter.reason}`);

  // ----------------------- case 2: small clean grant -------------------------
  const small: Proposal = {
    id: "CLEAN-SMALL-01",
    title: "Operator guide and release documentation",
    description:
      "Write the operator guide, publish it with the release and include the docs build in CI.",
    amountLovelace: 10n * ADA,
    treasuryLovelace: TREASURY_LOVELACE,
    proposer: proposer.address,
    beneficiary: builder.address,
    turnoutPct: 35,
    quorumPct: 20,
    timing: {
      submittedOnHoliday: false,
      votingWindowHours: 168,
      hoursToVoteEnd: 72,
    },
    milestone: {
      summary: "Publish the operator guide and wire its build into CI",
      proofPlan:
        "https://github.com/example/grantee/releases/tag/v0.1-docs with the CI logs and the rendered guide",
    },
  };

  const smallDecision = await guard.assess(small);
  printDecision("case 2 — small clean grant", small, smallDecision);
  if (smallDecision.decision !== "allow") {
    throw new Error("the guard must allow the small clean grant");
  }
  if (!guard.fundingStatus(smallDecision).allowed) {
    throw new Error("an allowed proposal must be able to enter escrow");
  }

  const smallPlan = small.milestone;
  if (smallPlan === null) throw new Error("case 2 lost its milestone");
  const smallMilestone = `DAO grant ${small.id}: ${smallPlan.summary}`;
  const smallHex = stringToHex(smallMilestone);
  const createSmall = await escrow.createEscrow({
    clientWallet: treasury.wallet,
    builderPkh: builder.pkh,
    payoutAddress: builder.address,
    backupPayoutAddress: backup.address,
    guardians: [guardian.pkh],
    milestone: smallMilestone,
    locked: small.amountLovelace,
  });
  await waitForTx(provider, createSmall, script.address);
  let stateSmall = await stateInTx(provider, script.address, createSmall, smallHex);
  record(
    `case 2 — 10 ADA enters escrow, not paid out (threshold ${ada(stateSmall.datum.threshold)})`,
    createSmall,
  );

  const proofSmall = await escrow.submitProof({
    proof: smallPlan.proofPlan,
    builder: builder.wallet,
    state: stateSmall,
  });
  await waitForTx(provider, proofSmall, script.address);
  stateSmall = await stateInTx(provider, script.address, proofSmall, smallHex);
  record("case 2 — builder submits the milestone proof", proofSmall);

  const releaseSmall = await escrow.approveRelease({
    amount: 2n * ADA,
    proof: "operator guide reviewed and accepted",
    client: treasury.wallet,
    state: stateSmall,
  });
  await waitForTx(provider, releaseSmall.txHash, script.address);
  stateSmall = await stateInTx(provider, script.address, releaseSmall.txHash, smallHex);
  await expectPayment(provider, releaseSmall.txHash, builder.address, 2n * ADA);
  record(
    "case 2 — 2 ADA released below the 5 ADA threshold (no guardian needed)",
    releaseSmall.txHash,
  );

  const smallRemaining = stateSmall.lovelace;
  const refundSmall = await escrow.rejectAndRefund({
    reason: "remaining balance returned after the small milestone was paid",
    client: treasury.wallet,
    state: stateSmall,
  });
  await waitForTx(provider, refundSmall, treasury.address);
  await expectPayment(provider, refundSmall, treasury.address, smallRemaining);
  record(
    `case 2 — remaining ${ada(smallRemaining)} refunded, escrow closed`,
    refundSmall,
  );

  // ----------------------- case 3: large clean grant -------------------------
  const large: Proposal = {
    id: "CLEAN-LARGE-02",
    title: "v1.0 client and independent audit",
    description:
      "Deliver the v1.0 client, a public audit report and reproducible release builds, paid through milestone escrow.",
    amountLovelace: 220n * ADA,
    treasuryLovelace: TREASURY_LOVELACE,
    proposer: proposer.address,
    beneficiary: builder.address,
    turnoutPct: 42,
    quorumPct: 20,
    timing: {
      submittedOnHoliday: false,
      votingWindowHours: 168,
      hoursToVoteEnd: 96,
    },
    milestone: {
      summary:
        "Deliver the v1.0 client, a public audit report and reproducible release builds",
      proofPlan:
        "https://github.com/example/grantee/releases/tag/v1.0 with the audit report and CI logs",
    },
  };

  const largeDecision = await guard.assess(large);
  printDecision("case 3 — large clean grant", large, largeDecision);
  if (largeDecision.decision !== "allow") {
    throw new Error("the guard must allow the large clean grant into escrow");
  }
  if (!guard.fundingStatus(largeDecision).allowed) {
    throw new Error("an allowed proposal must be able to enter escrow");
  }

  const largePlan = large.milestone;
  if (largePlan === null) throw new Error("case 3 lost its milestone");
  const largeMilestone = `DAO grant ${large.id}: ${largePlan.summary}`;
  const largeHex = stringToHex(largeMilestone);
  const createLarge = await escrow.createEscrow({
    clientWallet: treasury.wallet,
    builderPkh: builder.pkh,
    payoutAddress: builder.address,
    backupPayoutAddress: backup.address,
    guardians: [guardian.pkh],
    milestone: largeMilestone,
    locked: large.amountLovelace,
  });
  await waitForTx(provider, createLarge, script.address);
  let stateLarge = await stateInTx(provider, script.address, createLarge, largeHex);

  const creationOutputs = await provider.fetchUTxOs(createLarge);
  const direct = creationOutputs.filter(
    (u) =>
      u.output.address === builder.address ||
      u.output.address === proposer.address,
  );
  if (direct.length > 0) {
    throw new Error(
      "the allowed large grant paid the beneficiary/proposer directly instead of entering escrow",
    );
  }
  if (stateLarge.lovelace !== large.amountLovelace) {
    throw new Error("the escrow did not receive the full allowed amount");
  }
  record(
    `case 3 — 220 ADA enters escrow at ${script.address}; no output pays the proposer or beneficiary`,
    createLarge,
    `locked ${ada(stateLarge.lovelace)}, threshold ${ada(stateLarge.datum.threshold)}`,
  );

  const proofLarge = await escrow.submitProof({
    proof: largePlan.proofPlan,
    builder: builder.wallet,
    state: stateLarge,
  });
  await waitForTx(provider, proofLarge, script.address);
  stateLarge = await stateInTx(provider, script.address, proofLarge, largeHex);
  record("case 3 — builder submits the milestone proof", proofLarge);

  const largeBlocked = await escrow.approveRelease({
    amount: 130n * ADA,
    proof: "v1.0 release tranche",
    client: treasury.wallet,
    state: stateLarge,
    attempt: true,
  });
  if (largeBlocked.rejected === undefined) {
    throw new Error(
      "expected the ledger to refuse a 130 ADA release without the guardian",
    );
  }
  record(
    "case 3 — 130 ADA release (> 110 ADA threshold) without the guardian: refused",
    largeBlocked.txHash,
    `ledger: ${short(largeBlocked.rejected)}`,
  );

  const releaseLarge = await escrow.approveRelease({
    amount: 130n * ADA,
    proof: "v1.0 audit and release reviewed; guardian co-signed",
    client: treasury.wallet,
    guardian: guardian.wallet,
    state: stateLarge,
  });
  await waitForTx(provider, releaseLarge.txHash, script.address);
  stateLarge = await stateInTx(provider, script.address, releaseLarge.txHash, largeHex);
  await expectPayment(provider, releaseLarge.txHash, builder.address, 130n * ADA);
  const head = auditRows(stateLarge.datum)[0]!;
  record(
    "case 3 — same 130 ADA release with the guardian co-signature: released",
    releaseLarge.txHash,
    `audit head: ${head.action} · ${ada(head.amount)} · ${head.detail}`,
  );

  // ------------------------------ review log --------------------------------
  console.log("\nGuard review log (append-only, in memory):");
  for (const entry of guard.reviewLog()) {
    console.log(
      `  ${entry.proposalId}: ${entry.decision} by ${entry.guardian.slice(0, 10)}… at ${entry.reviewedAt} — "${entry.reason}"`,
    );
    if (entry.unlockAfter !== null) {
      console.log(`    approval timelock until ${entry.unlockAfter}`);
    }
  }

  console.log("\nEscrow case 3 audit log (newest first):");
  for (const row of auditRows(stateLarge.datum)) {
    const when = new Date(row.time).toISOString().replace("T", " ").slice(0, 19);
    console.log(
      `  ${row.action.padEnd(8)} ${ada(row.amount).padStart(9)}  ${when} UTC  ${row.detail}`,
    );
  }

  console.log("\n================ guard cases ================");
  console.log(
    `case 1 ${bonk.id}: ${bonkDecision.decision.toUpperCase()} (${bonkDecision.hardFlags.length} hard flags, failClosed=${bonkDecision.failClosed}) — no escrow, guardian review ${review.decision}`,
  );
  console.log(
    `case 2 ${small.id}: ${smallDecision.decision.toUpperCase()} — escrow, proof, 2 ADA release, remainder refunded`,
  );
  console.log(
    `case 3 ${large.id}: ${largeDecision.decision.toUpperCase()} — ${ada(large.amountLovelace)} escrow (not direct payout), proof, 130 ADA release guardian co-signed`,
  );

  console.log("\n================ transactions ================");
  for (const row of rows) {
    console.log(`${row.label}\n  ${row.tx}`);
    if (row.note) console.log(`  ${row.note}`);
  }
  console.log(
    `\nCase 3 escrow remains open with ${ada(stateLarge.lovelace)} locked after the 130 ADA release.`,
  );
}

main().catch((err) => {
  console.error(
    "\nGuard demo failed:",
    err instanceof Error ? err.message : err,
  );
  process.exitCode = 1;
});
