import {
  BuiltTx,
  Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr,
  mConStr0,
  mConStr1,
  NetworkInput,
  output,
  resolvePaymentKeyHash,
  serializeAddressObj,
  slotAt,
  spend,
  stringToHex,
  timeAt,
  TxBuilder,
  validity,
  type Signer,
  type TxPart,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findValidator,
  LANGUAGE_VERSION,
  type Blueprint,
  type GiftCardProvider,
} from "./contract.js";

// MeshJS bindings for the Milestone Escrow core (on-chain/validators/escrow.ak).
// One escrow, two flows: an individual client/freelancer escrow and a DAO
// treasury/builder grant are the same object — funds locked for a milestone,
// released only to the two payout addresses fixed at creation, with releases
// above half the locked amount co-signed by a guardian, backup-address payouts
// always co-signed by a guardian and logged with a fixed reason, and
// freeze/unfreeze recorded in the datum's audit list.
//
// A creation is a plain payment to the script with an inline `EscrowDatum`.
// Every spend passes the full datum (Option) plus the action as the redeemer,
// and returns or closes the escrow with a continuation output holding the
// updated datum — `released`, `frozen` and the prepended audit entry. The audit
// `time` is the transaction's validity lower bound, so each spend pins that
// bound to a slot and writes `timeAt(network, slot)` into the entry, which is
// exactly the POSIX ms the validator reads from the script context.

/** One audit-log line, as stored in the datum (byte arrays in hex). */
export type AuditEntry = {
  /** Action name, hex-encoded UTF-8, e.g. "proof", "release", "freeze". */
  action: string;
  /** Key hash (hex) that authorized the action. */
  actor: string;
  /** Lovelace released by this action (0 for proof/freeze/unfreeze). */
  amount: bigint;
  /** POSIX ms of the transaction's validity lower bound. */
  time: bigint;
  /** Proof link/text or freeze/unfreeze reason, hex-encoded UTF-8. */
  detail: string;
};

/** The escrow datum, with byte arrays as hex and the audit log decoded. */
export type EscrowDatum = {
  /** Client (DAO treasurer) key hash, hex. */
  client: string;
  /** Address the client gets a refund on, bech32 bytes as hex. */
  clientAddress: string;
  /** Builder (grantee) key hash, hex; the only key that can submit proofs. */
  builder: string;
  /** The address every ordinary release pays, bech32 bytes as hex; fixed at creation. */
  payoutAddress: string;
  /**
   * The recovery address, bech32 bytes as hex; fixed at creation and always a
   * different wallet from `payoutAddress`. A release here is only valid with a
   * guardian co-signature.
   */
  backupPayoutAddress: string;
  /** Guardian key hashes (hex): co-sign large or backup releases, freeze/unfreeze. */
  guardians: string[];
  /** Milestone text, hex-encoded UTF-8. */
  milestone: string;
  /** Total lovelace locked. */
  locked: bigint;
  /** Releases above this need a guardian co-signature; locked / 2. */
  threshold: bigint;
  /** Lovelace released so far. */
  released: bigint;
  /** While true, releases and refunds are blocked. */
  frozen: boolean;
  /** Newest entry first (the validator prepends). */
  audit: AuditEntry[];
};

/** A named action; the redeemer is encoded from it (see `ACTION` alternatives). */
export type EscrowAction =
  | { kind: "submit-proof"; proof: string }
  | { kind: "approve-release"; amount: bigint; proof: string }
  | { kind: "reject-refund"; reason: string }
  | { kind: "freeze"; reason: string }
  | { kind: "unfreeze"; reason: string };

/** The escrow sitting on chain: its UTxO, parsed datum and lovelace. */
export type EscrowState = {
  utxo: UTxO;
  datum: EscrowDatum;
  lovelace: bigint;
};

/** The compiled escrow script and the address it locks funds at. */
export type EscrowScripts = { script: string; address: string };

/** The raw compiled `milestone_escrow.spend` validator (or throws). */
export function getEscrowValidator(blueprint: Blueprint | null = bundledBlueprint): string {
  if (blueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(blueprint, "milestone_escrow.spend");
}

export function hasBundledEscrowValidator(
  blueprint: Blueprint | null = bundledBlueprint,
): boolean {
  return (
    blueprint !== null &&
    blueprint.validators.some((v) => v.title.endsWith(".milestone_escrow.spend"))
  );
}

// --------------------------- datum encoding --------------------------------

/**
 * Plutus `Address` data for a bech32 address, in the shape the stdlib's
 * `Address`/`Referenced` types serialize to: `Constr 0 [credential, option]`,
 * with the stake credential `Some (Inline credential)` (three constructors).
 */
function addressData(bech32: string): Data {
  const d = deserializeAddress(bech32);
  const payment: Data = d.scriptHash
    ? mConStr1([d.scriptHash])
    : mConStr0([d.pubKeyHash]);
  const stake: Data = d.stakeScriptCredentialHash
    ? mConStr0([mConStr0([mConStr1([d.stakeScriptCredentialHash])])])
    : d.stakeCredentialHash
      ? mConStr0([mConStr0([mConStr0([d.stakeCredentialHash])])])
      : mConStr1([]);
  return mConStr0([payment, stake]);
}

/** The 12 `EscrowDatum` fields, in the record's order (Constr 0). */
function datumFields(d: EscrowDatum): Data[] {
  return [
    d.client,
    addressData(d.clientAddress),
    d.builder,
    addressData(d.payoutAddress),
    addressData(d.backupPayoutAddress),
    d.guardians,
    d.milestone,
    d.locked,
    d.threshold,
    d.released,
    d.frozen ? mConStr1([]) : mConStr0([]), // Bool: True/False
    d.audit.map(auditEntryData),
  ];
}

function auditEntryData(e: AuditEntry): Data {
  return mConStr0([e.action, e.actor, e.amount, e.time, e.detail]);
}

/** Encode a datum for an inline output. */
export function datumData(d: EscrowDatum): Data {
  return mConStr0(datumFields(d));
}

/** Redeemer alternatives, in the validator's order. */
const ACTION = {
  submitProof: 0,
  approveRelease: 1,
  rejectAndRefund: 2,
  freeze: 3,
  unfreeze: 4,
} as const;

/**
 * The spent input's redeemer. The datum is not part of it: the ledger hands
 * the validator the inline datum (as `Option<EscrowDatum>`), the redeemer is
 * the action, then the spent output reference and the transaction context.
 */
function redeemerData(action: EscrowAction): Data {
  switch (action.kind) {
    case "submit-proof":
      return mConStr(ACTION.submitProof, [stringToHex(action.proof)]);
    case "approve-release":
      return mConStr(ACTION.approveRelease, [
        action.amount,
        stringToHex(action.proof),
      ]);
    case "reject-refund":
      return mConStr(ACTION.rejectAndRefund, [stringToHex(action.reason)]);
    case "freeze":
      return mConStr(ACTION.freeze, [stringToHex(action.reason)]);
    case "unfreeze":
      return mConStr(ACTION.unfreeze, [stringToHex(action.reason)]);
  }
}

const actionName = (a: EscrowAction): string =>
  a.kind === "submit-proof"
    ? "proof"
    : a.kind === "approve-release"
      ? "release"
      : a.kind === "reject-refund"
        ? "refund"
        : a.kind;

/**
 * The fixed audit detail every backup payout carries. The validator builds the
 * continuation datum itself, so this exact text (UTF-8, including the em dash)
 * is part of what it accepts.
 */
export const BACKUP_RELEASE_REASON = "backup payout — main address lost";

/** The continuation datum after an action appends its audit entry. */
export function nextDatum(
  d: EscrowDatum,
  action: EscrowAction,
  actor: string,
  time: bigint,
  options?: { backupRelease?: boolean },
): EscrowDatum {
  const backupRelease =
    options?.backupRelease === true && action.kind === "approve-release";
  const entry: AuditEntry = {
    action: stringToHex(backupRelease ? "release_backup" : actionName(action)),
    actor,
    amount: action.kind === "approve-release" ? action.amount : 0n,
    time,
    detail: stringToHex(
      backupRelease
        ? BACKUP_RELEASE_REASON
        : action.kind === "submit-proof" || action.kind === "approve-release"
          ? action.proof
          : action.reason,
    ),
  };
  return {
    ...d,
    released: action.kind === "approve-release" ? d.released + action.amount : d.released,
    frozen: action.kind === "freeze" ? true : action.kind === "unfreeze" ? false : d.frozen,
    audit: [entry, ...d.audit],
  };
}

// --------------------------- datum decoding --------------------------------

/** The JSON shapes `deserializeDatum` (Mesh) returns. */
type JsonDatum =
  | { constructor: number | bigint; fields: JsonDatum[] }
  | { list: JsonDatum[] }
  | { int: bigint }
  | { bytes: string };

const asConstr = (d: JsonDatum) => d as { constructor: number | bigint; fields: JsonDatum[] };
const asBytes = (d: JsonDatum) => (d as { bytes: string }).bytes;
const asInt = (d: JsonDatum) => BigInt((d as { int: bigint }).int);
const asList = (d: JsonDatum) => (d as { list: JsonDatum[] }).list;
const asBool = (d: JsonDatum) => Number(asConstr(d).constructor) === 1;

const addressFromData = (node: JsonDatum, networkId: number): string =>
  serializeAddressObj(
    node as unknown as Parameters<typeof serializeAddressObj>[0],
    networkId,
  );

/** Parse a decoded datum (from `deserializeDatum`) into the typed record. */
export function parseEscrowDatum(
  decoded: JsonDatum,
  networkId = 0,
): EscrowDatum {
  const f = asConstr(decoded).fields;
  return {
    client: asBytes(f[0]!),
    clientAddress: addressFromData(f[1]!, networkId),
    builder: asBytes(f[2]!),
    payoutAddress: addressFromData(f[3]!, networkId),
    backupPayoutAddress: addressFromData(f[4]!, networkId),
    guardians: asList(f[5]!).map(asBytes),
    milestone: asBytes(f[6]!),
    locked: asInt(f[7]!),
    threshold: asInt(f[8]!),
    released: asInt(f[9]!),
    frozen: asBool(f[10]!),
    audit: asList(f[11]!).map((entry) => {
      const e = asConstr(entry).fields;
      return {
        action: asBytes(e[0]!),
        actor: asBytes(e[1]!),
        amount: asInt(e[2]!),
        time: asInt(e[3]!),
        detail: asBytes(e[4]!),
      };
    }),
  };
}

/** The datum held by an escrow UTxO (throws if it holds no inline datum). */
export function parseUtxoDatum(utxo: UTxO, networkId = 0): EscrowDatum {
  if (utxo.output.plutusData === undefined) {
    throw new Error("The UTxO holds no inline datum; it is not an escrow output.");
  }
  return parseEscrowDatum(
    deserializeDatum<JsonDatum>(utxo.output.plutusData),
    networkId,
  );
}

const hexToText = (hex: string): string | null => {
  if (hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    bytes[i] = byte;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** A human-readable audit row (decoded text where possible). */
export type AuditRow = {
  action: string;
  actor: string;
  amount: bigint;
  time: number;
  detail: string;
};

/** Decode the audit log for display, newest first. */
export function auditRows(d: EscrowDatum): AuditRow[] {
  return d.audit.map((e) => ({
    action: hexToText(e.action) ?? e.action,
    actor: e.actor,
    amount: e.amount,
    time: Number(e.time),
    detail: hexToText(e.detail) ?? e.detail,
  }));
}

// ------------------------------- the clock ---------------------------------

/**
 * The validity lower bound to pin, and the POSIX ms it stands for. A lower
 * bound just in the past keeps the transaction immediately valid; the datum
 * records exactly the time the validator will read from it (Mesh rounds `from`
 * up to the first slot starting at or after it).
 */
export function auditSlot(
  network: NetworkInput,
  nowMs = Date.now(),
): { from: number; slot: number; time: bigint } {
  const from = nowMs - 3000;
  const slot = slotAt(network, from, "up");
  return { from, slot, time: BigInt(Math.trunc(timeAt(network, slot))) };
}

// ---------------------------- the contract ---------------------------------

const utxoLovelace = (utxo: UTxO): bigint => {
  const asset = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(asset?.quantity ?? "0");
};

export type EscrowContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: GiftCardProvider;
  /** The network transactions are built for ("preview" | ... | customNetwork). */
  network: NetworkInput;
  /**
   * Who pays fees and gets change for escrow spends and the creation. A
   * devnet operator/relayer keeps a refund a single output at the client's
   * address (a client-paid refund would add its own change output there).
   */
  payer: TxWallet;
};

/**
 * Bindings for one escrow script. The validator has no parameters, so every
 * escrow shares one address; the datum is per escrow. `payer` covers fees so
 * actors only have to sign.
 */
export class EscrowContract {
  private readonly provider: GiftCardProvider;
  private readonly network: NetworkInput;
  private readonly networkId: number;
  private readonly payer: TxWallet;
  private readonly script: string;
  private readonly scriptAddress: string;

  constructor(input: EscrowContractInput) {
    this.provider = input.provider;
    this.network = input.network;
    this.networkId = input.network === "mainnet" ? 1 : 0;
    this.payer = input.payer;
    this.script = getEscrowValidator();
    this.scriptAddress = this.newBuilder().scriptAddress({
      code: this.script,
      version: LANGUAGE_VERSION,
    });
  }

  private newBuilder(evaluate = true): TxBuilder {
    return new TxBuilder({
      network: this.network,
      provider: this.provider,
      // A null evaluator keeps the redeemer's preset execution units and skips
      // local evaluation, so an invalid spend can be built and submitted.
      ...(evaluate ? {} : { evaluator: null }),
    });
  }

  /** The parameterless script and its address (shared by every escrow). */
  getScripts(): EscrowScripts {
    return { script: this.script, address: this.scriptAddress };
  }

  /** The UTxO holding an escrow (the one with an inline datum), if any. */
  async findEscrowUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scriptAddress);
    return utxos.find((u) => u.output.plutusData !== undefined);
  }

  /** The escrow's UTxO and decoded datum, or undefined when none is locked. */
  async read(): Promise<EscrowState | undefined> {
    const utxo = await this.findEscrowUtxo();
    if (utxo === undefined) return undefined;
    return {
      utxo,
      lovelace: utxoLovelace(utxo),
      datum: parseUtxoDatum(utxo, this.networkId),
    };
  }

  /**
   * Lock funds for a milestone. The client (DAO treasurer or individual
   * client) pays `locked`; the main and backup payout addresses, guardians,
   * milestone and the half-of-locked threshold are fixed in the datum for
   * good. The two payout addresses must be distinct wallets: the backup is the
   * key-loss recovery path, not a second copy of the main key.
   */
  async createEscrow(params: {
    clientWallet: TxWallet;
    /** Defaults to the client wallet's change address (also the refund address). */
    clientAddress?: string;
    /** Builder key hash, hex (a Mesh wallet's payment key hash). */
    builderPkh: string;
    /** The address ordinary releases pay. */
    payoutAddress: string;
    /** The recovery address; a separate wallet/key from `payoutAddress`. */
    backupPayoutAddress: string;
    /** Guardian key hashes, hex. Signing guardians must be among them. */
    guardians: string[];
    milestone: string;
    locked: bigint;
  }): Promise<string> {
    if (params.locked <= 0n) throw new Error("locked must be positive");
    assertSeparatePayouts(params.payoutAddress, params.backupPayoutAddress);
    const clientAddress =
      params.clientAddress ?? (await params.clientWallet.getChangeAddress());
    const guardians = params.guardians.map((g) => g.toLowerCase());
    if (guardians.length === 0) throw new Error("at least one guardian is required");
    const datum: EscrowDatum = {
      client: resolvePaymentKeyHash(clientAddress),
      clientAddress,
      builder: params.builderPkh.toLowerCase(),
      payoutAddress: params.payoutAddress,
      backupPayoutAddress: params.backupPayoutAddress,
      guardians,
      milestone: stringToHex(params.milestone),
      locked: params.locked,
      threshold: params.locked / 2n,
      released: 0n,
      frozen: false,
      audit: [],
    };

    const builder = this.newBuilder();
    const built = await builder.build(
      [
        output({
          address: this.scriptAddress,
          value: { lovelace: datum.locked },
          datum: { type: "inline", data: datumData(datum) },
          label: "escrow",
        }),
      ],
      { payer: params.clientWallet },
    );
    await built.sign();
    await built.submit();
    return built.txHash;
  }

  /**
   * Build, sign (payer + the given signers) and submit one escrow spend.
   * `required` lists the key hashes Mesh must wait for; the validator checks
   * them against `extra_signatories`. `makeContinuation` receives the exact
   * audit time so the datum matches what the validator computes.
   */
  private async spendEscrow(params: {
    state: EscrowState;
    action: EscrowAction;
    makeContinuation?: (time: bigint) => EscrowDatum;
    /** Additional outputs (payout/refund); the continuation is added for you. */
    outputs?: TxPart[];
    required: string[];
    signers: TxWallet[];
    continuationLovelace?: bigint;
    /**
     * Preset execution units: Mesh skips its local evaluation, so a
     * transaction the ledger will reject still gets built. With
     * `allowRejection`, the refusal is returned instead of thrown.
     */
    exUnits?: { mem: number; steps: number };
    allowRejection?: boolean;
  }): Promise<{ built: BuiltTx; rejected?: string }> {
    const { state } = params;
    const { from, time } = auditSlot(this.network);
    const builder = this.newBuilder(params.exUnits === undefined);

    const redeemer = redeemerData(params.action);
    const parts: TxPart[] = [
      validity({ from }),
      ...params.required.map((keyHash) =>
        guard.pubKey({ keyHash: keyHash.toLowerCase() }),
      ),
      spend.plutus({
        utxo: state.utxo,
        script: { code: this.script, version: LANGUAGE_VERSION },
        redeemer: params.exUnits
          ? { data: redeemer, exUnits: params.exUnits }
          : { data: redeemer },
        label: "escrow",
      }),
    ];
    if (params.outputs) parts.push(...params.outputs);
    const continuation = params.makeContinuation?.(time);
    if (continuation) {
      parts.push(
        output({
          address: this.scriptAddress,
          value: { lovelace: params.continuationLovelace ?? state.lovelace },
          datum: { type: "inline", data: datumData(continuation) },
          label: "escrow",
        }),
      );
    }

    const built = await builder.build(parts, { payer: this.payer });
    await built.sign(); // the fee payer
    if (params.signers.length > 0) {
      await built.sign({ signers: params.signers as Signer[] });
    }
    let rejected: string | undefined;
    try {
      await built.submit();
    } catch (err) {
      if (!params.allowRejection) throw err;
      rejected = errorText(err);
    }
    return { built, rejected };
  }

  /**
   * The builder (grantee) records a proof link/text for the milestone. Works
   * while frozen: freezing blocks money movement, not bookkeeping.
   */
  async submitProof(params: {
    proof: string;
    builder: TxWallet;
    state?: EscrowState;
  }): Promise<string> {
    const state = params.state ?? (await this.requireState());
    const action: EscrowAction = { kind: "submit-proof", proof: params.proof };
    const { built } = await this.spendEscrow({
      state,
      action,
      makeContinuation: (time) =>
        nextDatum(state.datum, action, state.datum.builder, time),
      required: [state.datum.builder],
      signers: [params.builder],
    });
    return built.txHash;
  }

  /**
   * The client approves a milestone and releases `amount` lovelace. By default
   * it pays the main payout address; `payout: "backup"` pays the recovery
   * address and needs the guardian at any amount. Above the threshold a
   * guardian must co-sign in either mode.
   *
   * A normal call pre-checks the datum and lets Mesh evaluate the script, so
   * mistakes are caught before submission. `attempt: true` skips those checks,
   * pins execution units and returns the node's refusal — used to show, on
   * chain, that a frozen, under-signed or mispaid release is rejected.
   */
  async approveRelease(params: {
    amount: bigint;
    proof: string;
    client: TxWallet;
    guardian?: TxWallet;
    state?: EscrowState;
    /** Pay the backup recovery address instead of the main one. */
    payout?: "main" | "backup";
    /** Pay somewhere else entirely (must be refused). */
    payTo?: string;
    attempt?: boolean;
  }): Promise<{ txHash: string; rejected?: string }> {
    const state = params.state ?? (await this.requireState());
    const d = state.datum;
    const remaining = d.locked - d.released;
    if (params.amount <= 0n || params.amount > remaining) {
      throw new Error(`amount must be within 1..${remaining}`);
    }
    const backup = params.payout === "backup";
    const large = params.amount > d.threshold;
    let guardianPkh: string | undefined;
    if (params.guardian !== undefined && (large || backup)) {
      guardianPkh = await walletPkh(params.guardian);
      if (!d.guardians.includes(guardianPkh)) {
        throw new Error(`key ${guardianPkh} is not a guardian of this escrow`);
      }
    }
    if (!params.attempt) {
      if (d.frozen) throw new Error("the escrow is frozen; release is blocked");
      if (params.payTo !== undefined) {
        throw new Error("releases must pay the recorded payout addresses");
      }
      if (backup && guardianPkh === undefined) {
        throw new Error("a backup payout always needs a guardian co-signature");
      }
      if (large && guardianPkh === undefined) {
        throw new Error(
          `releases above ${d.threshold} lovelace need a guardian co-signature`,
        );
      }
    }

    const action: EscrowAction = {
      kind: "approve-release",
      amount: params.amount,
      proof: params.proof,
    };
    const destination =
      params.payTo ?? (backup ? d.backupPayoutAddress : d.payoutAddress);
    // In attempt mode there may be no guardian at all: the transaction is
    // built anyway and the ledger must refuse it for the missing co-signature.
    // The datum names a recorded guardian so the only violated rule is the
    // signature, not the audit shape.
    const backupActor = guardianPkh ?? d.guardians[0] ?? d.client;
    let required = [d.client];
    let signers = [params.client];
    if (guardianPkh !== undefined && params.guardian !== undefined) {
      required = [d.client, guardianPkh];
      signers = [params.client, params.guardian];
    }
    const { built, rejected } = await this.spendEscrow({
      state,
      action,
      makeContinuation: (time) =>
        nextDatum(d, action, backup ? backupActor : d.client, time, {
          backupRelease: backup,
        }),
      outputs: [
        output({
          address: destination,
          value: { lovelace: params.amount },
          label: "payout",
        }),
      ],
      required,
      signers,
      continuationLovelace: state.lovelace - params.amount,
      exUnits: params.attempt
        ? { mem: 1_000_000, steps: 400_000_000 }
        : undefined,
      allowRejection: params.attempt,
    });
    return { txHash: built.txHash, rejected };
  }

  /**
   * The client rejects the proof: the remaining lovelace returns to the
   * client address and the escrow closes (no continuation output). The refund
   * transaction is the closing audit record.
   */
  async rejectAndRefund(params: {
    reason: string;
    client: TxWallet;
    state?: EscrowState;
  }): Promise<string> {
    const state = params.state ?? (await this.requireState());
    const d = state.datum;
    if (d.frozen) throw new Error("the escrow is frozen; refund is blocked");
    const action: EscrowAction = { kind: "reject-refund", reason: params.reason };
    const { built } = await this.spendEscrow({
      state,
      action,
      outputs: [
        output({
          address: d.clientAddress,
          value: { lovelace: state.lovelace },
          label: "refund",
        }),
      ],
      required: [d.client],
      signers: [params.client],
    });
    return built.txHash;
  }

  /** A guardian freezes the escrow (blocks release and refund). */
  async freeze(params: {
    reason: string;
    guardian: TxWallet;
    state?: EscrowState;
  }): Promise<string> {
    return this.guardianAction("freeze", params);
  }

  /** A guardian lifts a freeze. */
  async unfreeze(params: {
    reason: string;
    guardian: TxWallet;
    state?: EscrowState;
  }): Promise<string> {
    return this.guardianAction("unfreeze", params);
  }

  private async guardianAction(
    kind: "freeze" | "unfreeze",
    params: { reason: string; guardian: TxWallet; state?: EscrowState },
  ): Promise<string> {
    const state = params.state ?? (await this.requireState());
    const acting = await walletPkh(params.guardian);
    if (!state.datum.guardians.includes(acting)) {
      throw new Error(`key ${acting} is not a guardian of this escrow`);
    }
    const action: EscrowAction = { kind, reason: params.reason };
    const { built } = await this.spendEscrow({
      state,
      action,
      makeContinuation: (time) => nextDatum(state.datum, action, acting, time),
      required: [acting],
      signers: [params.guardian],
    });
    return built.txHash;
  }

  private async requireState(): Promise<EscrowState> {
    const state = await this.read();
    if (state === undefined) {
      throw new Error(`No escrow found at ${this.scriptAddress}; lock one first.`);
    }
    return state;
  }
}

/** A wallet's payment key hash, lowercase hex. */
export async function walletPkh(wallet: TxWallet): Promise<string> {
  return resolvePaymentKeyHash(await wallet.getChangeAddress()).toLowerCase();
}

/**
 * The backup must be a different wallet from the main payout — the recovery
 * path is worthless if losing one key loses both addresses. The chain can only
 * compare `Address` values, so this also rejects a base/enterprise variant of
 * the same payment key.
 */
function assertSeparatePayouts(main: string, backup: string): void {
  const paymentHash = (address: string): string => {
    const d = deserializeAddress(address);
    return d.pubKeyHash || d.scriptHash;
  };
  const mainHash = paymentHash(main);
  const backupHash = paymentHash(backup);
  if (main === backup || (mainHash.length > 0 && mainHash === backupHash)) {
    throw new Error(
      "the backup payout must be a separate wallet/key from the main payout",
    );
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) return `${err.message}: ${cause.message}`;
    if (typeof cause === "string" && cause.length > 0) {
      return `${err.message}: ${cause}`;
    }
    return err.message;
  }
  return String(err);
}
