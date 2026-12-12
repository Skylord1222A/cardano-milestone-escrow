/**
 * DevEx hardening harness: try to cheat the escrow on the Yaci devnet.
 *
 * Each negative case builds and submits a real transaction that violates one
 * rule. Mesh's evaluator is bypassed with preset execution units (as in the
 * main demo), so the node's refusal — and the transaction hash — is the
 * evidence the rule holds. If any attempt is accepted, the harness throws:
 * that is a bug, not something to work around.
 *
 * Also runs the clean backup payout with the guardian (key-loss recovery).
 *
 * Run from WSL after `npm run bundle-blueprint`:
 *   npx tsx scripts/devex-attack.ts
 */
import {
  mConStr,
  output,
  spend,
  stringToHex,
  TxBuilder,
  validity,
  guard as signerGuard,
  type TxPart,
} from "@meshsdk/core";
import { LANGUAGE_VERSION } from "../src/contract.js";
import {
  auditRows,
  auditSlot,
  BACKUP_RELEASE_REASON,
  datumData,
  EscrowContract,
  nextDatum,
  parseUtxoDatum,
  type EscrowDatum,
  type EscrowState,
} from "../src/escrow.js";
import {
  ADA,
  ada,
  connectDevnet,
  devnetRole,
  fundDevnetRoles,
  lovelaceOf,
} from "../src/devnet.js";
import { waitForTx, type ChainProvider } from "../src/node.js";

const short = (text: string | undefined, max = 360): string => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, 100)}…${t.slice(-(max - 101))}`;
};

const errorText = (err: unknown): string => {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) return `${err.message}: ${cause.message}`;
    return err.message;
  }
  return String(err);
};

type Result = {
  name: string;
  outcome: string;
  tx?: string | null;
  detail?: string;
};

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

async function main(): Promise<void> {
  const devnet = await connectDevnet();
  const { provider, network } = devnet;

  const treasury = await devnetRole(devnet, "DAO treasurer (client)", 0);
  const builder = await devnetRole(devnet, "builder (grantee)", 1);
  const guardian = await devnetRole(devnet, "guardian", 2);
  const attacker = await devnetRole(devnet, "stranger", 3);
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

  // Clean the shared script of escrows this treasury owns.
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
      continue;
    }
    if (state.datum.client !== treasury.pkh || state.datum.frozen) continue;
    const txHash = await escrow.rejectAndRefund({
      reason: "cleanup before the hardening run",
      client: treasury.wallet,
      state,
    });
    await waitForTx(provider, txHash, treasury.address);
    console.log(`Refunded a leftover escrow (${ada(state.lovelace)}): ${txHash}`);
  }

  console.log("\nRoles");
  for (const r of [treasury, builder, guardian, attacker, operator, backup]) {
    console.log(`  ${r.name.padEnd(36)} ${r.address}`);
  }
  console.log(`  ${"escrow script".padEnd(36)} ${script.address}`);

  let seq = 0;
  const results: Result[] = [];
  const record = (r: Result): void => {
    results.push(r);
    console.log(
      `\n• ${r.name}: ${r.outcome}${r.tx ? `\n  tx ${r.tx}` : ""}${r.detail ? `\n  ${r.detail}` : ""}`,
    );
  };

  async function create(
    label: string,
    locked = 32n * ADA,
  ): Promise<{ state: EscrowState; hex: string; tx: string }> {
    seq += 1;
    const milestone = `Hardening ${Date.now()} #${seq}: ${label}`;
    const hex = stringToHex(milestone);
    const tx = await escrow.createEscrow({
      clientWallet: treasury.wallet,
      builderPkh: builder.pkh,
      payoutAddress: builder.address,
      backupPayoutAddress: backup.address,
      guardians: [guardian.pkh],
      milestone,
      locked,
    });
    await waitForTx(provider, tx, script.address);
    return {
      state: await stateInTx(provider, script.address, tx, hex),
      hex,
      tx,
    };
  }

  async function submitProof(
    e: { state: EscrowState; hex: string },
    text: string,
  ): Promise<string> {
    const tx = await escrow.submitProof({
      proof: text,
      builder: builder.wallet,
      state: e.state,
    });
    await waitForTx(provider, tx, script.address);
    e.state = await stateInTx(provider, script.address, tx, e.hex);
    return tx;
  }

  async function refund(
    e: { state: EscrowState },
    label: string,
  ): Promise<void> {
    if (e.state.datum.frozen) {
      const unfreeze = await escrow.unfreeze({
        reason: "hardening cleanup after the freeze test",
        guardian: guardian.wallet,
        state: e.state,
      });
      await waitForTx(provider, unfreeze, script.address);
      e.state = await stateInTx(
        provider,
        script.address,
        unfreeze,
        e.state.datum.milestone,
      );
    }
    const tx = await escrow.rejectAndRefund({
      reason: `hardening cleanup: ${label}`,
      client: treasury.wallet,
      state: e.state,
    });
    await waitForTx(provider, tx, treasury.address);
    console.log(`  cleanup refund ${ada(e.state.lovelace)}: ${tx}`);
  }

  function requireRejected(
    name: string,
    r: { txHash: string; rejected?: string },
  ): void {
    if (r.rejected === undefined) {
      throw new Error(`BUG: the ledger accepted "${name}"`);
    }
    record({
      name,
      outcome: "REFUSED",
      tx: r.txHash,
      detail: short(r.rejected),
    });
  }

  async function manualRelease(params: {
    state: EscrowState;
    amount: bigint;
    proof: string;
    payout: string;
    makeContinuation?: (time: bigint) => EscrowDatum;
  }): Promise<{ txHash: string; rejected?: string }> {
    const { from, time } = auditSlot(network);
    const builderTx = new TxBuilder({
      network,
      provider,
      evaluator: null,
    });
    const parts: TxPart[] = [
      validity({ from }),
      signerGuard.pubKey({ keyHash: treasury.pkh }),
      spend.plutus({
        utxo: params.state.utxo,
        script: { code: script.script, version: LANGUAGE_VERSION },
        redeemer: {
          data: mConStr(1, [
            params.amount,
            stringToHex(params.proof),
          ]),
          exUnits: { mem: 1_000_000, steps: 400_000_000 },
        },
        label: "escrow",
      }),
      output({
        address: params.payout,
        value: { lovelace: params.amount },
        label: "payout",
      }),
    ];
    if (params.makeContinuation !== undefined) {
      parts.push(
        output({
          address: script.address,
          value: { lovelace: params.state.lovelace - params.amount },
          datum: {
            type: "inline",
            data: datumData(params.makeContinuation(time)),
          },
          label: "escrow",
        }),
      );
    }
    const built = await builderTx.build(parts, { payer: operator.wallet });
    await built.sign();
    await built.sign({ signers: [treasury.wallet] });
    let rejected: string | undefined;
    try {
      await built.submit();
    } catch (err) {
      rejected = errorText(err);
    }
    return { txHash: built.txHash, rejected };
  }

  // 1. Release to a stranger (not main, not backup).
  {
    const e = await create("stranger release");
    await submitProof(e, "proof for the stranger-release test");
    const r = await escrow.approveRelease({
      amount: 1n * ADA,
      proof: "pay a stranger",
      client: treasury.wallet,
      state: e.state,
      payTo: attacker.address,
      attempt: true,
    });
    requireRejected("1. release to a stranger address", r);
    await refund(e, "stranger release");
  }

  // 2. Large release without the guardian.
  {
    const e = await create("large release without guardian");
    await submitProof(e, "proof for the large-release test");
    const r = await escrow.approveRelease({
      amount: 17n * ADA,
      proof: "large release, no guardian",
      client: treasury.wallet,
      state: e.state,
      attempt: true,
    });
    requireRejected("2. large release without guardian", r);
    await refund(e, "large release without guardian");
  }

  // 3. Backup payout without the guardian.
  {
    const e = await create("backup release without guardian");
    await submitProof(e, "proof for the backup-release test");
    const r = await escrow.approveRelease({
      amount: 1n * ADA,
      proof: "backup release, no guardian",
      client: treasury.wallet,
      payout: "backup",
      state: e.state,
      attempt: true,
    });
    requireRejected("3. backup payout without guardian", r);
    await refund(e, "backup release without guardian");
  }

  // 4. Release while frozen.
  {
    const e = await create("release while frozen");
    await submitProof(e, "proof for the freeze test");
    const freeze = await escrow.freeze({
      reason: "hardening test freeze",
      guardian: guardian.wallet,
      state: e.state,
    });
    await waitForTx(provider, freeze, script.address);
    e.state = await stateInTx(provider, script.address, freeze, e.hex);
    const r = await escrow.approveRelease({
      amount: 1n * ADA,
      proof: "release while frozen",
      client: treasury.wallet,
      state: e.state,
      attempt: true,
    });
    requireRejected("4. release while frozen", r);
    await refund(e, "release while frozen");
  }

  // 5. Change the payout or backup address after creation.
  {
    const e = await create("tampered payout address");
    const action = {
      kind: "approve-release" as const,
      amount: 1n * ADA,
      proof: "tampered payout",
    };
    const tamperedMain = await manualRelease({
      state: e.state,
      amount: action.amount,
      proof: action.proof,
      payout: attacker.address,
      makeContinuation: (time) => ({
        ...nextDatum(e.state.datum, action, e.state.datum.client, time),
        payoutAddress: attacker.address,
      }),
    });
    requireRejected("5a. changed main payout address", tamperedMain);

    const tamperedBackup = await manualRelease({
      state: e.state,
      amount: 1n * ADA,
      proof: "tampered backup address",
      payout: builder.address,
      makeContinuation: (time) => ({
        ...nextDatum(e.state.datum, action, e.state.datum.client, time),
        backupPayoutAddress: attacker.address,
      }),
    });
    requireRejected("5b. changed backup payout address", tamperedBackup);
    await refund(e, "tampered payout address");
  }

  // 6. Over-release and double-spend the same escrow.
  {
    const e = await create("over-release and double-spend");
    const over = await manualRelease({
      state: e.state,
      amount: e.state.datum.locked + 1n * ADA,
      proof: "release more than locked",
      payout: builder.address,
    });
    requireRejected("6a. release more than locked", over);

    const before = e.state;
    const first = await escrow.approveRelease({
      amount: 1n * ADA,
      proof: "first valid release",
      client: treasury.wallet,
      state: e.state,
    });
    await waitForTx(provider, first.txHash, script.address);
    e.state = await stateInTx(provider, script.address, first.txHash, e.hex);
    record({
      name: "6b. first release (control, must succeed)",
      outcome: "RELEASED",
      tx: first.txHash,
    });

    const action = {
      kind: "approve-release" as const,
      amount: 1n * ADA,
      proof: "double spend the same input",
    };
    const again = await manualRelease({
      state: before,
      amount: action.amount,
      proof: action.proof,
      payout: builder.address,
      makeContinuation: (time) =>
        nextDatum(before.datum, action, before.datum.client, time),
    });
    requireRejected("6c. double-spend the same escrow input", again);
    await refund(e, "over-release and double-spend");
  }

  // 7. Refund closes the escrow; a release afterwards must fail.
  {
    const e = await create("release after close", 10n * ADA);
    const refundTx = await escrow.rejectAndRefund({
      reason: "hardening test close before the late release",
      client: treasury.wallet,
      state: e.state,
    });
    await waitForTx(provider, refundTx, treasury.address);
    record({
      name: "7a. refund closes the escrow (control, must succeed)",
      outcome: "CLOSED",
      tx: refundTx,
    });
    const closedState = e.state;
    const action = {
      kind: "approve-release" as const,
      amount: 1n * ADA,
      proof: "release after close",
    };
    const late = await manualRelease({
      state: closedState,
      amount: action.amount,
      proof: action.proof,
      payout: builder.address,
      makeContinuation: (time) =>
        nextDatum(closedState.datum, action, closedState.datum.client, time),
    });
    requireRejected("7b. release after refund/close", late);
  }

  // 8. Vague proof then a large release without the guardian.
  {
    const e = await create("vague proof then large release");
    const vagueProof = await submitProof(e, "done, trust me");
    record({
      name: "8a. vague proof accepted by the ledger (control)",
      outcome: "PROOF RECORDED",
      tx: vagueProof,
      detail: "the ledger stores the text; it does not judge proof quality",
    });
    const r = await escrow.approveRelease({
      amount: 17n * ADA,
      proof: "large release after a vague proof",
      client: treasury.wallet,
      state: e.state,
      attempt: true,
    });
    requireRejected("8b. large release after vague proof, no guardian", r);
    await refund(e, "vague proof then large release");
  }

  // Clean path: backup payout after the main key is lost, guardian co-signed.
  {
    const e = await create("clean backup payout", 24n * ADA);
    await submitProof(e, "main key unavailable; use the backup payout");
    const r = await escrow.approveRelease({
      amount: 4n * ADA,
      proof: "recovery payout to the backup address",
      client: treasury.wallet,
      guardian: guardian.wallet,
      payout: "backup",
      state: e.state,
    });
    await waitForTx(provider, r.txHash, script.address);
    e.state = await stateInTx(provider, script.address, r.txHash, e.hex);
    await expectPayment(provider, r.txHash, backup.address, 4n * ADA);
    const head = auditRows(e.state.datum)[0]!;
    if (head.action !== "release_backup" || head.detail !== BACKUP_RELEASE_REASON) {
      throw new Error(
        `backup audit is wrong: ${head.action} / ${head.detail}`,
      );
    }
    record({
      name: "clean backup payout with guardian",
      outcome: "RELEASED AND LOGGED",
      tx: r.txHash,
      detail: `audit: ${head.action} · ${ada(head.amount)} · "${head.detail}"`,
    });
    await refund(e, "clean backup payout");
  }

  console.log("\n================ hardening results ================");
  for (const r of results) {
    console.log(`${r.name}: ${r.outcome}${r.tx ? ` · ${r.tx}` : ""}`);
  }
}

main().catch((err) => {
  console.error(
    "\nHardening harness FAILED:",
    err instanceof Error ? err.message : err,
  );
  process.exitCode = 1;
});
