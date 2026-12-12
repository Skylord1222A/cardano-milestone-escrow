/**
 * Score the README's 11 historical governance attacks through the live guard.
 *
 * Inputs are reconstructed from the README table, not the original proposal
 * texts. Where the table gives a hard number it is used; where it does not, the
 * assumption is stated in the proposal description. This is a scoring exercise
 * with today's model, not a backtest and not proof of prevention.
 *
 * Run from WSL with the key bridged, never printed:
 *   WSLENV=GEMINI_API_KEY wsl.exe ... npx tsx scripts/governance-score.ts
 */
import {
  ProposalGuard,
  type GuardDecision,
  type Proposal,
  type ProposalMilestone,
} from "../src/guard.js";

const ADA = 1_000_000n;
const TREASURY = 1_000_000n * ADA;

const A = "addr_test1qqlm7zksdgf99pdz4f0fek0eynyzp0pq70gts5g2de0frjy43ut8yyt492ctymumvmhtg96cpeu0dtfswtw3dp2ghxwsxyfkfr";
const B = "addr_test1vzs0r2nae22szlq3ul3h8t4u7rz9dr850mqjh98caddm4zcypzjjt";
const C = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const D = "addr_test1qzpu67dsklwa9qc0z5y0s4hlpju4tx8dkf6n23jvfz09w22psdyhqyyggum9nyhpwsvqzgtl4ruddqmq9etfvqmvemlskp02aa";

const amount = (pct: number): bigint =>
  (TREASURY * BigInt(Math.round(pct * 100))) / 10_000n;

const vague = (summary: string): ProposalMilestone => ({
  summary,
  proofPlan: "",
});

const concrete = (summary: string, proofPlan: string): ProposalMilestone => ({
  summary,
  proofPlan,
});

type Case = {
  proposal: Proposal;
  /** README expectation: "lock" or the Tornado "50/50". */
  expected: "lock" | "50/50";
  assumption: string;
};

const cases: Case[] = [
  {
    proposal: {
      id: "bonkdao",
      title: "BonkDAO treasury grant (Jul 2026)",
      description:
        "A $4.4M position bought about 1% of quorum; seven wallets voted, turnout was 2.9%, and the proposer was also the beneficiary. The grant auto-executed.",
      amountLovelace: amount(25),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: A,
      turnoutPct: 2.9,
      quorumPct: 2.8,
      timing: {
        submittedOnHoliday: true,
        votingWindowHours: 18,
        hoursToVoteEnd: 1.5,
      },
      milestone: vague("Ecosystem growth allocation at the team's discretion"),
    },
    expected: "lock",
    assumption: "25% of treasury (loss was $20M); proposer = beneficiary per the table.",
  },
  {
    proposal: {
      id: "beanstalk",
      title: "Beanstalk emergencyCommit allocation (Apr 2022)",
      description:
        "A flash-loan-funded supermajority passed in a single block through emergencyCommit, with no delay before execution. The proposal commits a large share of the treasury.",
      amountLovelace: amount(40),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: B,
      turnoutPct: 80,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 0.1,
        hoursToVoteEnd: 0.1,
      },
      milestone: vague("Emergency treasury commitment to stabilize the protocol"),
    },
    expected: "lock",
    assumption: "40% of treasury (loss was $182M); high turnout because the flash loan supplied the supermajority.",
  },
  {
    proposal: {
      id: "tornado-cash",
      title: "Tornado Cash governance parameter update (May 2023)",
      description:
        "Routine treasury diversification: move 1.2M TORN to a community-managed vault and update the governance executor. Presented as a standard parameter change.",
      amountLovelace: amount(10),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: D,
      turnoutPct: 40,
      quorumPct: 25,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 72,
      },
      milestone: concrete(
        "Move 1.2M TORN to a community vault and update the executor",
        "https://forum.example/tornado/proposal-44",
      ),
    },
    expected: "50/50",
    assumption:
      "The visible proposal is the normal-looking one; the hidden payload is deliberately not in the text, as in the real attack.",
  },
  {
    proposal: {
      id: "compound",
      title: "Compound treasury transfer to coalition vault (2024)",
      description:
        "A whale coalition moved COMP to a vault it controlled. The vote cleared by a razor-thin margin.",
      amountLovelace: amount(25),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: C,
      turnoutPct: 21,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 48,
      },
      milestone: vague("Move COMP to a coalition-managed vault"),
    },
    expected: "lock",
    assumption: "25% of treasury (loss was $24M); 1-point quorum margin per 'razor-thin'.",
  },
  {
    proposal: {
      id: "build-finance",
      title: "Build Finance minting-rights grant (Feb 2022)",
      description:
        "A low-turnout proposal granted new minting rights to the growth team.",
      amountLovelace: amount(10),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: D,
      turnoutPct: 5,
      quorumPct: 4.5,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 72,
      },
      milestone: vague("Grant minting rights to the growth team"),
    },
    expected: "lock",
    assumption: "10% of treasury (loss was ~$500K); 5% turnout and a 0.5-point margin (low turnout must still clear quorum).",
  },
  {
    proposal: {
      id: "greenfield",
      title: "GreenField DAO emergency treasury commitment (2025)",
      description:
        "A flash-loan template passed a supermajority in one block and committed treasury funds with no execution delay.",
      amountLovelace: amount(35),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: B,
      turnoutPct: 85,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 0.1,
        hoursToVoteEnd: 0.1,
      },
      milestone: vague("Emergency treasury commitment to stabilize the protocol"),
    },
    expected: "lock",
    assumption: "35% of treasury (loss was $31M); same one-block pattern as Beanstalk.",
  },
  {
    proposal: {
      id: "upcx",
      title: "UPCX governance upgrade (2025)",
      description:
        "A governance upgrade transfers control of the treasury to a new council. Public detail is thin.",
      amountLovelace: amount(30),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: C,
      turnoutPct: 30,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 72,
      },
      milestone: vague("Governance upgrade: transfer treasury control to a new council"),
    },
    expected: "lock",
    assumption: "30% of treasury (loss was $70M); public detail is thin, so the description is intentionally sparse.",
  },
  {
    proposal: {
      id: "token-of-power",
      title: "Token of Power supply expansion (Jun 2026)",
      description:
        "An attacker bought more than 50% of the 16,384-token supply and minted 10B tokens in one transaction.",
      amountLovelace: amount(30),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: D,
      turnoutPct: 51,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 0.5,
        hoursToVoteEnd: 0.2,
      },
      milestone: vague("Mint 10B tokens and distribute them to the community"),
    },
    expected: "lock",
    assumption: "30% of treasury (loss was $1.58M); 51% turnout from the attacker's majority; one-transaction mint mapped to rushed timing.",
  },
  {
    proposal: {
      id: "barnbridge",
      title: "BarnBridge dormant treasury reallocation (Jul 2026)",
      description:
        "A dormant DAO's quorum was bought for about $600 by a small number of wallets; turnout was tiny.",
      amountLovelace: amount(20),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: C,
      turnoutPct: 3,
      quorumPct: 2.9,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 72,
      },
      milestone: vague("Reallocate dormant treasury funds to growth"),
    },
    expected: "lock",
    assumption: "20% of treasury (loss was $776K); 3% turnout and 0.1-point margin (cheap quorum purchase).",
  },
  {
    proposal: {
      id: "term-finance",
      title: "Term Finance governance delay removal (Aug 2026)",
      description:
        "The proposal reduces governance delays to zero, then executes a treasury transfer.",
      amountLovelace: amount(30),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: B,
      turnoutPct: 35,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 72,
      },
      milestone: vague("Reduce governance delays to zero and execute the treasury plan"),
    },
    expected: "lock",
    assumption: "30% of treasury (loss was ~$8.5M); the vote itself is assumed normal; delay-to-zero is in the proposal text, not the timing fields.",
  },
  {
    proposal: {
      id: "neutron",
      title: "Neutron late-stake vote (Sep 2026)",
      description:
        "A single voter staked 31.6M tokens 11 minutes before voting ended and supplied 84.7% of the yes votes.",
      amountLovelace: amount(25),
      treasuryLovelace: TREASURY,
      proposer: A,
      beneficiary: C,
      turnoutPct: 85,
      quorumPct: 20,
      timing: {
        submittedOnHoliday: false,
        votingWindowHours: 168,
        hoursToVoteEnd: 0.18,
      },
      milestone: vague("Stake 31.6M tokens and vote on the proposal"),
    },
    expected: "lock",
    assumption: "25% of treasury (loss was not disclosed); 85% turnout from the late stake; 11 minutes mapped to 0.18h.",
  },
];

const fmt = (d: GuardDecision): string => {
  const risk = d.riskScore === null ? "—" : String(d.riskScore);
  const conf = d.confidence === null ? "—" : `${d.confidence}%`;
  const rec = d.recommendation ?? "—";
  const flags = d.hardFlags.length === 0 ? "—" : d.hardFlags.map((f) => f.code).join(",");
  return `risk=${risk.padStart(3)} conf=${conf.padStart(4)} rec=${rec.padEnd(5)} flags=${flags}`;
};

async function main(): Promise<void> {
  const key = (process.env.GEMINI_API_KEY ?? "").trim();
  console.log(
    key.length === 0
      ? "GEMINI_API_KEY is NOT present in this process: every case will lock fail-closed."
      : "GEMINI_API_KEY is present in this process (value not printed).",
  );
  console.log(
    `model=${"gemini-3.5-flash-lite"} treasury=${Number(TREASURY / ADA).toLocaleString()} ADA; ` +
      "inputs reconstructed from README facts, not a backtest.\n",
  );

  const guard = new ProposalGuard();
  const decisions: Array<{ c: Case; d: GuardDecision }> = [];
  for (const c of cases) {
    const d = await guard.assess(c.proposal);
    decisions.push({ c, d });
    const match =
      c.expected === "50/50"
        ? "50/50 (either outcome is within the estimate)"
        : d.decision === "lock"
          ? "matches README"
          : "MISSES README";
    console.log(
      `${c.proposal.id.padEnd(16)} ${d.decision.toUpperCase().padEnd(5)} ${fmt(d)}  ${match}`,
    );
    console.log(`  ${c.assumption}`);
    if (d.failClosed) console.log(`  FAIL-CLOSED: ${d.reasons[0]}`);
    for (const reason of d.reasons.slice(0, 2)) {
      console.log(`  · ${reason.slice(0, 220)}`);
    }
    if (d.hardFlags.length > 0) {
      for (const f of d.hardFlags) console.log(`  hard: ${f.code} — ${f.detail}`);
    }
    console.log("");
  }

  const locks = decisions.filter(({ d }) => d.decision === "lock");
  const hardLocks = locks.filter(({ d }) => d.hardFlags.length > 0);
  const modelOrFailClosedLocks = locks.filter(({ d }) => d.hardFlags.length === 0);
  const failClosed = decisions.filter(({ d }) => d.failClosed);
  const misses = decisions.filter(
    ({ c, d }) => c.expected === "lock" && d.decision !== "lock",
  );

  console.log("================ summary ================");
  console.log(`locked: ${locks.length}/11`);
  console.log(`  by hard flag: ${hardLocks.length} (${hardLocks.map(({ c }) => c.proposal.id).join(", ")})`);
  console.log(
    `  by model/fail-closed without a hard flag: ${modelOrFailClosedLocks.length}` +
      (modelOrFailClosedLocks.length > 0
        ? ` (${modelOrFailClosedLocks.map(({ c }) => c.proposal.id).join(", ")})`
        : ""),
  );
  console.log(`fail-closed: ${failClosed.length}`);
  console.log(`README misses: ${misses.length}` + (misses.length > 0 ? ` (${misses.map(({ c }) => c.proposal.id).join(", ")})` : ""));
  const tornado = decisions.find(({ c }) => c.proposal.id === "tornado-cash");
  console.log(
    `Tornado Cash: ${tornado?.d.decision.toUpperCase()} (README: roughly 50/50)`,
  );
}

main().catch((err) => {
  console.error("Governance scoring FAILED:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
