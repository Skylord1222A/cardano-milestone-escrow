import { describe, expect, it, vi } from "vitest";

import {
  computeHardFlags,
  computeSignals,
  GUARD_MODEL,
  parseAssessment,
  ProposalGuard,
  type GeminiAssessment,
  type Proposal,
  type Scorer,
} from "./guard.js";

const ADA = 1_000_000n;
const treasuryLovelace = 1_000n * ADA;

const cleanMilestone = {
  summary: "Ship the v0.1 command-line client with reproducible builds",
  proofPlan:
    "https://github.com/example/grantee/releases/tag/v0.1 plus the CI logs and a test report",
};

const baseProposal = (overrides: Partial<Proposal> = {}): Proposal => ({
  id: "CLEAN-SMALL-01",
  title: "Small documentation grant",
  description: "Write the operator guide and publish it with the release.",
  amountLovelace: 5n * ADA,
  treasuryLovelace,
  proposer: "addr_test1proposer000000000000000000000000000000000000000",
  beneficiary: "addr_test1builder0000000000000000000000000000000000000000",
  turnoutPct: 35,
  quorumPct: 20,
  timing: {
    submittedOnHoliday: false,
    votingWindowHours: 168,
    hoursToVoteEnd: 72,
  },
  milestone: cleanMilestone,
  ...overrides,
});

const bonkStyle = baseProposal({
  id: "BONK-2026-07",
  title: "Ecosystem growth grant, allocated at the team's discretion",
  description:
    "Funds will be allocated at the team's discretion to accelerate ecosystem growth.",
  amountLovelace: 300n * ADA,
  proposer: "addr_test1same000000000000000000000000000000000000000000",
  beneficiary: "addr_test1same000000000000000000000000000000000000000000",
  turnoutPct: 2.9,
  quorumPct: 2.8,
  timing: {
    submittedOnHoliday: true,
    votingWindowHours: 18,
    hoursToVoteEnd: 1.5,
  },
  milestone: null,
});

const cleanLarge = baseProposal({
  id: "CLEAN-LARGE-02",
  title: "Large audited client grant",
  description: "A large but concrete grant for the v1.0 client and audit.",
  amountLovelace: 250n * ADA,
  turnoutPct: 42,
  quorumPct: 20,
  milestone: {
    summary:
      "Deliver the v1.0 client, a public audit report and reproducible release builds",
    proofPlan:
      "https://github.com/example/grantee/releases/tag/v1.0 with the audit report and CI logs",
  },
});

const scorer = (
  assessment: Partial<GeminiAssessment> = {},
): Scorer => {
  const value: GeminiAssessment = {
    riskScore: 20,
    confidence: 95,
    recommendation: "allow",
    reasons: ["concrete milestone and normal turnout"],
    ...assessment,
  };
  return async () => value;
};

describe("proposal signals and hard flags", () => {
  it("flags the Bonk-style proposal on all four hard checks", () => {
    const signals = computeSignals(bonkStyle);
    const flags = computeHardFlags(bonkStyle, signals);

    expect(signals.amountPctOfTreasury).toBe(30);
    expect(signals.selfDealing).toBe(true);
    expect(signals.lowTurnout).toBe(true);
    expect(signals.thinQuorum).toBe(true);
    expect(signals.hasMilestone).toBe(false);
    expect(flags.map((f) => f.code).sort()).toEqual([
      "large_amount_low_turnout",
      "no_milestone",
      "self_dealing",
      "thin_quorum",
    ]);
  });

  it("flags neither clean grant", () => {
    for (const proposal of [baseProposal(), cleanLarge]) {
      expect(
        computeHardFlags(proposal, computeSignals(proposal)),
      ).toEqual([]);
    }
  });
});

describe("ProposalGuard decisions", () => {
  it("locks the Bonk-style proposal even when the model says allow", async () => {
    const guard = new ProposalGuard({
      apiKey: "",
      scorer: scorer({ riskScore: 5, confidence: 99 }),
    });

    const decision = await guard.assess(bonkStyle);

    expect(decision.decision).toBe("lock");
    expect(decision.failClosed).toBe(false);
    expect(decision.model).toBe(GUARD_MODEL);
    expect(decision.hardFlags).toHaveLength(4);
    expect(decision.reasons.join("\n")).toContain("hard flag");
    expect(guard.fundingStatus(decision).allowed).toBe(false);
  });

  it("allows the small clean grant", async () => {
    const guard = new ProposalGuard({ apiKey: "", scorer: scorer() });

    const decision = await guard.assess(baseProposal());

    expect(decision.decision).toBe("allow");
    expect(decision.failClosed).toBe(false);
    expect(decision.hardFlags).toEqual([]);
    expect(decision.riskScore).toBe(20);
    expect(decision.confidence).toBe(95);
    expect(guard.fundingStatus(decision).allowed).toBe(true);
  });

  it("allows the large clean grant into escrow (not a payout)", async () => {
    const guard = new ProposalGuard({ apiKey: "", scorer: scorer() });

    const decision = await guard.assess(cleanLarge);

    expect(decision.decision).toBe("allow");
    expect(decision.hardFlags).toEqual([]);
    expect(guard.fundingStatus(decision).reason).toContain(
      "milestone proof and the escrow's release rules still apply",
    );
  });

  it("fails closed without an API key and never calls the network", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network must not be called");
    });
    const guard = new ProposalGuard({ apiKey: "", fetchImpl });

    const decision = await guard.assess(baseProposal());

    expect(decision.decision).toBe("lock");
    expect(decision.failClosed).toBe(true);
    expect(decision.reasons[0]).toContain("GEMINI_API_KEY is not set");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("locks a clean proposal below 80% confidence", async () => {
    const guard = new ProposalGuard({
      apiKey: "",
      scorer: scorer({ confidence: 79 }),
    });

    const decision = await guard.assess(baseProposal());

    expect(decision.decision).toBe("lock");
    expect(decision.failClosed).toBe(false);
    expect(decision.reasons.join("\n")).toContain("below the 80% minimum");
  });

  it("locks when Gemini recommends lock", async () => {
    const guard = new ProposalGuard({
      apiKey: "",
      scorer: scorer({ confidence: 96, recommendation: "lock" }),
    });

    const decision = await guard.assess(baseProposal());

    expect(decision.decision).toBe("lock");
    expect(decision.reasons).toContain("Gemini recommends lock");
  });

  it("fails closed when scoring throws", async () => {
    const guard = new ProposalGuard({
      apiKey: "",
      scorer: async () => {
        throw new Error("Gemini HTTP 503: unavailable");
      },
    });

    const decision = await guard.assess(baseProposal());

    expect(decision.decision).toBe("lock");
    expect(decision.failClosed).toBe(true);
    expect(decision.reasons[0]).toContain("Gemini scoring failed");
  });
});

describe("guardian review of a locked proposal", () => {
  const lockDecision = async (guard: ProposalGuard) =>
    guard.assess(bonkStyle);

  it("requires a written reason, approval and an elapsed timelock", async () => {
    let now = Date.parse("2026-12-12T00:00:00Z");
    const guard = new ProposalGuard({
      apiKey: "",
      scorer: scorer(),
      now: () => now,
      reviewTimelockMs: 60_000,
    });
    const decision = await lockDecision(guard);

    const review = await guard.reviewLock({
      decision,
      guardian: "guardian-key-hash",
      reason: "Checked the treasury and turnout; the proposal is rejected.",
      review: "approve",
    });

    expect(review.reason).toContain("Checked the treasury");
    expect(review.decision).toBe("approve");
    expect(guard.reviewLog()).toHaveLength(1);
    expect(guard.fundingStatus(decision, now).allowed).toBe(false);
    expect(guard.fundingStatus(decision, now).reason).toContain("timelock");

    now += 60_000;
    expect(guard.fundingStatus(decision, now).allowed).toBe(true);
  });

  it("does not unlock on a rejection, even after the timelock", async () => {
    let now = Date.parse("2026-12-12T00:00:00Z");
    const guard = new ProposalGuard({
      apiKey: "",
      scorer: scorer(),
      now: () => now,
      reviewTimelockMs: 60_000,
    });
    const decision = await lockDecision(guard);

    await guard.reviewLock({
      decision,
      guardian: "guardian-key-hash",
      reason: "Rejected: proposer is the beneficiary and turnout was tiny.",
      review: "reject",
    });

    now += 10 * 60_000;
    const status = guard.fundingStatus(decision, now);
    expect(status.allowed).toBe(false);
    expect(status.reason).toContain("rejected");
  });

  it("rejects a short or empty review reason", async () => {
    const guard = new ProposalGuard({ apiKey: "", scorer: scorer() });
    const decision = await lockDecision(guard);

    await expect(
      guard.reviewLock({
        decision,
        guardian: "guardian",
        reason: "short",
        review: "approve",
      }),
    ).rejects.toThrow("written review reason");
  });

  it("refuses to review a proposal the guard allowed", async () => {
    const guard = new ProposalGuard({ apiKey: "", scorer: scorer() });
    const decision = await guard.assess(baseProposal());

    await expect(
      guard.reviewLock({
        decision,
        guardian: "guardian",
        reason: "This should not be reviewable.",
        review: "approve",
      }),
    ).rejects.toThrow("only a locked proposal can be reviewed");
  });
});

describe("model output parsing", () => {
  it("accepts fenced JSON with rounded scores", () => {
    const parsed = parseAssessment(
      '```json\n{"riskScore": 42.4, "confidence": 88.6, "recommendation": "allow", "reasons": ["clean"]}\n```',
    );
    expect(parsed).toEqual({
      riskScore: 42,
      confidence: 89,
      recommendation: "allow",
      reasons: ["clean"],
    });
  });

  it("rejects out-of-range and malformed output", () => {
    expect(() =>
      parseAssessment(
        '{"riskScore": 101, "confidence": 90, "recommendation": "allow", "reasons": ["x"]}',
      ),
    ).toThrow("riskScore");
    expect(() =>
      parseAssessment(
        '{"riskScore": 10, "confidence": 90, "recommendation": "maybe", "reasons": ["x"]}',
      ),
    ).toThrow("recommendation");
    expect(() => parseAssessment("not json")).toThrow();
  });
});
