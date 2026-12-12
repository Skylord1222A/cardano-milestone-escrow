import {
  customNetwork,
  deserializeDatum,
  serializeData,
  stringToHex,
  timeAt,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  auditRows,
  auditSlot,
  BACKUP_RELEASE_REASON,
  datumData,
  getEscrowValidator,
  hasBundledEscrowValidator,
  nextDatum,
  parseEscrowDatum,
  type EscrowAction,
  type EscrowDatum,
} from "./escrow.js";

// Pure tests for the escrow bindings: datum/redeemer encoding, the audit log,
// and the validity/audit-time relation. On-chain behaviour is covered by the
// Aiken tests in on-chain/validators/escrow.ak and by the devnet demo.

const client = "01".repeat(28) + "00";
const builder = "02".repeat(28) + "00";
const guardian = "03".repeat(28) + "00";

// A base address (payment + stake) and an enterprise one, both testnet.
const clientAddress =
  "addr_test1qqlm7zksdgf99pdz4f0fek0eynyzp0pq70gts5g2de0frjy43ut8yyt492ctymumvmhtg96cpeu0dtfswtw3dp2ghxwsxyfkfr";
const payoutAddress =
  "addr_test1vzs0r2nae22szlq3ul3h8t4u7rz9dr850mqjh98caddm4zcypzjjt";
// A different key hash from `payoutAddress` — the recovery wallet.
const backupPayoutAddress =
  "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

function datum(): EscrowDatum {
  return {
    client,
    clientAddress,
    builder,
    payoutAddress,
    backupPayoutAddress,
    guardians: [guardian],
    milestone: stringToHex("milestone 1: DAO grant shipped"),
    locked: 100_000_000n,
    threshold: 50_000_000n,
    released: 0n,
    frozen: false,
    audit: [],
  };
}

const roundtrip = (d: EscrowDatum): EscrowDatum =>
  parseEscrowDatum(deserializeDatum<never>(serializeData(datumData(d))));

describe("EscrowDatum encoding", () => {
  it("round-trips through the ledger representation", () => {
    const before = datum();
    const after = roundtrip(before);
    expect(after).toEqual(before);
  });

  it("keeps bigint values and the frozen flag", () => {
    const before: EscrowDatum = {
      ...datum(),
      released: 12_345_678n,
      frozen: true,
    };
    expect(roundtrip(before)).toEqual(before);
  });

  it("encodes the audit list in order with action, actor, amount, time and detail", () => {
    const before: EscrowDatum = {
      ...datum(),
      audit: [
        {
          action: stringToHex("release"),
          actor: client,
          amount: 10_000_000n,
          time: 1_700_000_000_123n,
          detail: stringToHex("ipfs://proof-1"),
        },
      ],
    };
    const after = roundtrip(before);
    expect(after).toEqual(before);
    expect(auditRows(after)).toEqual([
      {
        action: "release",
        actor: client,
        amount: 10_000_000n,
        time: 1_700_000_000_123,
        detail: "ipfs://proof-1",
      },
    ]);
  });
});

describe("nextDatum", () => {
  const time = 1_700_000_000_000n;

  it("prepends a proof entry and leaves the money untouched", () => {
    const next = nextDatum(
      datum(),
      { kind: "submit-proof", proof: "ipfs://proof-1" },
      builder,
      time,
    );
    expect(next.released).toBe(0n);
    expect(next.frozen).toBe(false);
    expect(next.audit).toHaveLength(1);
    expect(auditRows(next)[0]).toMatchObject({
      action: "proof",
      actor: builder,
      amount: 0n,
      detail: "ipfs://proof-1",
    });
  });

  it("adds a release amount and records the client as actor", () => {
    const next = nextDatum(
      datum(),
      { kind: "approve-release", amount: 10_000_000n, proof: "ipfs://proof-1" },
      client,
      time,
    );
    expect(next.released).toBe(10_000_000n);
    expect(auditRows(next)[0]).toMatchObject({
      action: "release",
      actor: client,
      amount: 10_000_000n,
    });
  });

  it("toggles frozen on freeze and unfreeze, and never moves money", () => {
    const frozen = nextDatum(
      datum(),
      { kind: "freeze", reason: "under review" },
      guardian,
      time,
    );
    expect(frozen.frozen).toBe(true);
    expect(frozen.released).toBe(0n);
    expect(auditRows(frozen)[0]).toMatchObject({
      action: "freeze",
      actor: guardian,
      detail: "under review",
    });

    const thawed = nextDatum(
      frozen,
      { kind: "unfreeze", reason: "cleared" },
      guardian,
      time,
    );
    expect(thawed.frozen).toBe(false);
    expect(thawed.audit.map((e) => auditRows({ ...thawed, audit: [e] })[0]!.action))
      .toEqual(["unfreeze", "freeze"]);
  });

  it("records a backup payout with its fixed action, guardian actor and reason", () => {
    const next = nextDatum(
      datum(),
      { kind: "approve-release", amount: 10_000_000n, proof: "not the log text" },
      guardian,
      time,
      { backupRelease: true },
    );
    expect(next.released).toBe(10_000_000n);
    expect(auditRows(next)[0]).toEqual({
      action: "release_backup",
      actor: guardian,
      amount: 10_000_000n,
      time: 1_700_000_000_000,
      detail: BACKUP_RELEASE_REASON,
    });
  });

  it("maps a refund to the 'refund' audit action", () => {
    const next = nextDatum(
      datum(),
      { kind: "reject-refund", reason: "vague proof" } as EscrowAction,
      client,
      time,
    );
    expect(auditRows(next)[0]).toMatchObject({
      action: "refund",
      detail: "vague proof",
    });
  });
});

describe("auditSlot", () => {
  const network = customNetwork({
    name: "test-devnet",
    systemStart: 1_700_000_000_000,
    slotLengthMs: 1000,
    epochLength: 600,
  });

  it("pins a slot whose start time is the recorded audit time", () => {
    const { from, slot, time } = auditSlot(network, 1_700_000_123_456);
    expect(time).toBe(BigInt(timeAt(network, slot)));
    // Mesh rounds `from` up to the first slot starting at or after it.
    expect(Number(time)).toBeGreaterThanOrEqual(from);
    expect(Number(time) - from).toBeLessThan(1000);
  });
});

describe("bundled validator", () => {
  it("finds the milestone_escrow spend validator in the blueprint", () => {
    expect(hasBundledEscrowValidator()).toBe(true);
    expect(getEscrowValidator().length).toBeGreaterThan(0);
  });
});
