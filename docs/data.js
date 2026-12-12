/*
 * Static evidence snapshot for the judge dashboard.
 *
 * Source: the hardening run at commit 0143483 (12 Dec 2026), on the local
 * Yaci DevKit devnet. Values are transcribed from that run's terminal output.
 * Successful transaction hashes were re-checked read-only against the local
 * Yaci indexer (HTTP 200) when this dashboard was built; rejected attempts are
 * not on chain by design and are labelled as attempt hashes.
 *
 * No keys, mnemonics, RPC endpoints, or live-network calls are included here.
 */
window.DASHBOARD = {
  meta: {
    commit: "0143483a15a5af5897fca92a4cdc0d109b9b505b",
    commitShort: "0143483",
    run: "12 Dec 2026",
    network: "Yaci DevKit · local devnet",
    repo: "https://github.com/Skylord1222A/cardano-milestone-escrow",
    readme: "https://github.com/Skylord1222A/cardano-milestone-escrow/blob/master/README.md",
    spec: "https://github.com/Skylord1222A/cardano-milestone-escrow/blob/master/spec/escrow.md",
    harness: "https://github.com/Skylord1222A/cardano-milestone-escrow/blob/master/off-chain/scripts/devex-attack.ts",
    scoring: "https://github.com/Skylord1222A/cardano-milestone-escrow/blob/master/off-chain/scripts/governance-score.ts",
    pages: "https://skylord1222a.github.io/cardano-milestone-escrow/",
    verification:
      "Successful tx hashes were re-checked read-only against the local Yaci indexer (HTTP 200) at build time. Rejected attempts never landed; their hashes are submitted-attempt hashes."
  },

  story: {
    title: "BonkDAO, July 2026",
    loss: "~$20M",
    turnout: "2.9%",
    wallets: 7,
    proposerIsBeneficiary: true,
    autoExecuted: true
  },

  guard: [
    {
      id: "BONK-2026-07",
      title: "Bonk-style proposal",
      decision: "LOCK",
      risk: 98,
      confidence: 99,
      flags: [
        "Large amount + low turnout",
        "Self-dealing",
        "Thin quorum",
        "No milestone"
      ],
      result: "Blocked before funding",
      detail:
        "30% of the treasury, 2.9% turnout against 2.8% quorum, proposer = beneficiary, no milestone. No escrow creation transaction was built.",
      amounts: [],
      txs: []
    },
    {
      id: "CLEAN-SMALL-01",
      title: "Small clean grant",
      decision: "ALLOW",
      risk: 10,
      confidence: 95,
      flags: [],
      result: "10 ADA into escrow · 2 ADA released · 8 ADA refunded",
      detail:
        "1% of the treasury, separate proposer and beneficiary, 35% turnout, concrete milestone. The 2 ADA release was below the 5 ADA threshold, so no guardian was needed.",
      amounts: [
        { label: "funded", value: "10 ADA" },
        { label: "released", value: "2 ADA" },
        { label: "refunded", value: "8 ADA" }
      ],
      txs: [
        {
          label: "Create escrow",
          hash: "d863ab510c2e1fd484363cd4fbe903e868bec74a778eca0a7e3c42695fb6a84f"
        },
        {
          label: "Submit proof",
          hash: "3b63a9870b6855e7ed9305009747d5a37bd0dae1b5d5e444e05b0ff462c3d871"
        },
        {
          label: "Release 2 ADA",
          hash: "527e66514037ff3840ff54f88f83a6b80cb752a9f4b5d51464d477631ab6beda"
        },
        {
          label: "Refund 8 ADA",
          hash: "9a5b54172c4f41bd240e1d72e470eaa63eb386c10c09c6306d00615f09683ce5"
        }
      ]
    },
    {
      id: "CLEAN-LARGE-02",
      title: "Large clean grant",
      decision: "ALLOW",
      risk: 25,
      confidence: 90,
      flags: [],
      result: "220 ADA into escrow only · 130 ADA released with guardian · 90 ADA remains locked",
      detail:
        "22% of the treasury, 42% turnout, separate proposer and beneficiary, concrete milestone. The 130 ADA release was above the 110 ADA threshold: refused without the guardian, released with the guardian. No direct payout at creation.",
      amounts: [
        { label: "funded", value: "220 ADA" },
        { label: "threshold", value: "110 ADA" },
        { label: "released", value: "130 ADA" },
        { label: "remaining", value: "90 ADA" }
      ],
      txs: [
        {
          label: "Create escrow",
          hash: "0e30f56ba7840d154b98a7b4a66b5e2436adaa3121ec9a86c71f5e68c18bccce"
        },
        {
          label: "Submit proof",
          hash: "8b27dd73b25b82e65fdc22c95d8af17bb863a59bdbe3c3f7328ef5c605962df1"
        },
        {
          label: "130 ADA without guardian — refused",
          hash: "67d302ffed4d49be4122389ec1fca0c9da59368fddaf085e1c950add5da6313b",
          refused: true
        },
        {
          label: "130 ADA with guardian — released",
          hash: "f11e8b019cb5515b46de85d8f5fe1eec89b99697ca6322ea3bf5e6c1fdcdacfe"
        }
      ]
    }
  ],

  governance: {
    caveat:
      "Single conservative run on reconstructed inputs, not a backtest, not proof of prevention; most model locks cited vague milestone/rushed timing; Tornado locked on visible signals, not the hidden payload.",
    summary: {
      locked: 11,
      total: 11,
      hard: 4,
      model: 7,
      failClosed: 0
    },
    cases: [
      {
        name: "BonkDAO",
        date: "Jul 2026",
        loss: "$20M",
        risk: 95,
        confidence: 95,
        mode: "hard",
        flags: ["Large + low turnout", "Self-dealing", "Thin quorum"],
        decision: "LOCK",
        expected: "lock",
        note: "Proposer = beneficiary; 2.9% turnout."
      },
      {
        name: "Beanstalk",
        date: "Apr 2022",
        loss: "$182M",
        risk: 85,
        confidence: 95,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "lock",
        note: "Flash-loan supermajority in one block."
      },
      {
        name: "Tornado Cash",
        date: "May 2023",
        loss: "control + 1.2M TORN",
        risk: 95,
        confidence: 95,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "50/50",
        note: "Visible signals only; hidden payload not detected."
      },
      {
        name: "Compound",
        date: "2024",
        loss: "$24M",
        risk: 85,
        confidence: 95,
        mode: "hard",
        flags: ["Thin quorum"],
        decision: "LOCK",
        expected: "lock",
        note: "Razor-thin vote; treasury sent to a coalition vault."
      },
      {
        name: "Build Finance",
        date: "Feb 2022",
        loss: "~$500K",
        risk: 85,
        confidence: 95,
        mode: "hard",
        flags: ["Thin quorum"],
        decision: "LOCK",
        expected: "lock",
        note: "Low turnout; minting rights granted."
      },
      {
        name: "GreenField DAO",
        date: "2025",
        loss: "$31M",
        risk: 85,
        confidence: 95,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "lock",
        note: "Flash-loan template; one-block commitment."
      },
      {
        name: "UPCX",
        date: "2025",
        loss: "$70M",
        risk: 85,
        confidence: 95,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "lock",
        note: "Governance hijack; thin public detail."
      },
      {
        name: "Token of Power",
        date: "Jun 2026",
        loss: "$1.58M",
        risk: 85,
        confidence: 95,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "lock",
        note: "Supply concentration; 10B mint in one transaction."
      },
      {
        name: "BarnBridge",
        date: "Jul 2026",
        loss: "$776K",
        risk: 95,
        confidence: 95,
        mode: "hard",
        flags: ["Large + low turnout", "Thin quorum"],
        decision: "LOCK",
        expected: "lock",
        note: "Dormant DAO; cheap quorum purchase."
      },
      {
        name: "Term Finance",
        date: "Aug 2026",
        loss: "~$8.5M",
        risk: 85,
        confidence: 95,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "lock",
        note: "Governance delays reduced to zero."
      },
      {
        name: "Neutron",
        date: "Sep 2026",
        loss: "not disclosed",
        risk: 75,
        confidence: 85,
        mode: "model",
        flags: [],
        decision: "LOCK",
        expected: "lock",
        note: "Last-minute stake; single-voter dominance."
      }
    ]
  },

  cheats: {
    summary: "8/8 refused at the ledger",
    attempts: [
      {
        label: "Stranger payout",
        detail: "Payout to an address that is neither the main nor the backup address.",
        tx: "e0e5a0358613f42ed370f635632373a0289a2f5d08b81db4964f81e1b4fef171",
        status: "HTTP 400 · TxSubmitFail",
        kind: "Release destination"
      },
      {
        label: "Large release, no guardian",
        detail: "Above the 16 ADA large-release threshold in a 32 ADA escrow.",
        tx: "9f6c95f30805848b8adc8514445f438f1a5991ecf8df7c0a684cad5e865741a2",
        status: "HTTP 400 · TxSubmitFail",
        kind: "Missing co-signature"
      },
      {
        label: "Backup payout, no guardian",
        detail: "A backup release below the large threshold still requires the guardian.",
        tx: "c53bbce5a79e608452138e9afb60b913253ad6a25cfd163132f7419cfc98b4e4",
        status: "HTTP 400 · TxSubmitFail",
        kind: "Backup rule"
      },
      {
        label: "Release while frozen",
        detail: "A guardian froze the escrow; the client then tried to release.",
        tx: "be725c185f63a07d3aa75698c4402842304f8e32303fb908bddaea8a3163d0d9",
        status: "HTTP 400 · TxSubmitFail",
        kind: "Freeze"
      },
      {
        label: "Changed main payout address",
        detail: "Tampered continuation datum and payout destination.",
        tx: "03c619b24c4c3736dae75a84784307686700ba1875c6ed7170b364f692217a1c",
        status: "Ledger refused",
        kind: "Immutable address"
      },
      {
        label: "Changed backup payout address",
        detail: "Tampered continuation datum changed only the backup address.",
        tx: "8c8bccf9fda0d141b15de5de857de8d8cbf4544d4cc53ca28a37386e131c578c",
        status: "Ledger refused",
        kind: "Immutable address"
      },
      {
        label: "Over-release",
        detail: "Amount greater than the remaining locked value, with no continuation.",
        tx: "a13f5cabea17d17a0caad3387231d9c8f9e640a885380ecc986489706e63bf3c",
        status: "Ledger refused",
        kind: "Amount limit"
      },
      {
        label: "Double-spend",
        detail: "A second release tried to spend the same escrow input after the first.",
        tx: "3f95c1201f495640e3af6a400ef70d8a771a76e70aa89c4505f5d863bf37f18e",
        status: "Ledger refused · spent input",
        kind: "Single spend"
      }
    ],
    extras: [
      {
        label: "Release after refund/close",
        tx: "dd2ad1ae2a884b8898a38a01f4145d08b9b57b0d86710db8b4854348f30a12ab"
      },
      {
        label: "Large release after vague proof",
        tx: "d609520c406f2feff9391e25274aeca61f315a7a4ff3526d92c45ccc1e6c17d6"
      },
      {
        label: "130 ADA large release without guardian",
        tx: "67d302ffed4d49be4122389ec1fca0c9da59368fddaf085e1c950add5da6313b"
      }
    ],
    controls: [
      {
        label: "First valid release",
        tx: "4f6f764b9b99b02703c7a23432d21660a14fe54c0d978d200737c975c391697a",
        status: "RELEASED"
      },
      {
        label: "Refund closes the escrow",
        tx: "52fea1575a64c537cdb755e64c58c6d5bda885d9f82b788830d87c52a6e5ee9f",
        status: "CLOSED"
      },
      {
        label: "Vague proof is recorded",
        tx: "c043f17c2f1ade1368167c8a86b90acbfdb2d5203328938e3085f971a0d3e956",
        status: "PROOF RECORDED"
      }
    ]
  },

  backup: {
    refused: {
      amount: "1 ADA",
      tx: "c53bbce5a79e608452138e9afb60b913253ad6a25cfd163132f7419cfc98b4e4",
      status: "REFUSED",
      why: "No guardian co-signature."
    },
    released: {
      amount: "4 ADA",
      tx: "c9b1d184f8afda5808077ea733c0097d654836bca45cc7ce50ae18006b8ff469",
      status: "RELEASED + LOGGED",
      audit: {
        action: "release_backup",
        actor: "guardian",
        amount: "4 ADA",
        when: "2026-12-12 01:57:40 UTC (tx block)",
        detail: "backup payout — main address lost"
      }
    },
    note:
      "The backup address is derived from a separate mnemonic. The validator builds the continuation itself, so a backup payout cannot be recorded as an ordinary release."
  },

  flows: {
    large: {
      tab: "Large clean grant",
      title: "Large clean grant",
      amount: "220 ADA",
      subtitle: "22% of a 1,000 ADA demo treasury · threshold 110 ADA",
      note:
        "This case shows the full path: escrow, proof, a refused large release without the guardian, then the guardian co-signed release. 90 ADA remains locked.",
      steps: [
        {
          kind: "lock",
          label: "Lock",
          actor: "DAO treasurer",
          amount: "220 ADA",
          when: "2026-12-12 02:08:11 UTC",
          why: "Vote approved funding into escrow; no direct payout.",
          tx: "0e30f56ba7840d154b98a7b4a66b5e2436adaa3121ec9a86c71f5e68c18bccce",
          txStatus: "on chain"
        },
        {
          kind: "proof",
          label: "Proof",
          actor: "Builder",
          amount: "0 ADA",
          when: "2026-12-12 02:08:14 UTC",
          why: "v1.0 release with audit report and CI logs.",
          tx: "8b27dd73b25b82e65fdc22c95d8af17bb863a59bdbe3c3f7328ef5c605962df1",
          txStatus: "on chain"
        },
        {
          kind: "refused",
          label: "Release attempt refused",
          actor: "DAO treasurer",
          amount: "130 ADA",
          when: "2026-12-12 02:08:15 UTC",
          why: "Above the 110 ADA threshold; no guardian co-signature.",
          tx: "67d302ffed4d49be4122389ec1fca0c9da59368fddaf085e1c950add5da6313b",
          txStatus: "rejected; not on chain"
        },
        {
          kind: "release",
          label: "Guardian co-sign + release",
          actor: "DAO treasurer + guardian",
          amount: "130 ADA",
          when: "2026-12-12 02:08:18 UTC",
          why: "Guardian co-signed; audit entry says the v1.0 audit and release were reviewed.",
          tx: "f11e8b019cb5515b46de85d8f5fe1eec89b99697ca6322ea3bf5e6c1fdcdacfe",
          txStatus: "on chain"
        },
        {
          kind: "remaining",
          label: "Remaining locked",
          actor: "Escrow",
          amount: "90 ADA",
          when: "after the release",
          why: "Still locked in the escrow; no further transaction.",
          tx: null,
          txStatus: "still locked"
        }
      ],
      auditNote:
        "Audit `time` is the slot time written into the datum; the transaction can land in a later block. The table is newest first.",
      audit: [
        {
          action: "release",
          actor: "client",
          amount: "130 ADA",
          when: "2026-12-12 02:08:14 UTC (recorded)",
          detail: "v1.0 audit and release reviewed; guardian co-signed"
        },
        {
          action: "proof",
          actor: "builder",
          amount: "0 ADA",
          when: "2026-12-12 02:08:10 UTC (recorded)",
          detail:
            "https://github.com/example/grantee/releases/tag/v1.0 with the audit report and CI logs"
        }
      ]
    },
    small: {
      tab: "Small clean grant",
      title: "Small clean grant",
      amount: "10 ADA",
      subtitle: "1% of a 1,000 ADA demo treasury · threshold 5 ADA",
      note:
        "The 2 ADA release is below the 5 ADA large-release threshold, so it needs no guardian. The remaining 8 ADA is refunded and the escrow closes.",
      steps: [
        {
          kind: "lock",
          label: "Lock",
          actor: "DAO treasurer",
          amount: "10 ADA",
          when: "2026-12-12 02:07:56 UTC",
          why: "Vote approved funding into escrow.",
          tx: "d863ab510c2e1fd484363cd4fbe903e868bec74a778eca0a7e3c42695fb6a84f",
          txStatus: "on chain"
        },
        {
          kind: "proof",
          label: "Proof",
          actor: "Builder",
          amount: "0 ADA",
          when: "2026-12-12 02:08:01 UTC",
          why: "Milestone proof recorded.",
          tx: "3b63a9870b6855e7ed9305009747d5a37bd0dae1b5d5e444e05b0ff462c3d871",
          txStatus: "on chain"
        },
        {
          kind: "release",
          label: "Release",
          actor: "DAO treasurer",
          amount: "2 ADA",
          when: "2026-12-12 02:08:05 UTC",
          why: "Below the 5 ADA threshold; no guardian needed.",
          tx: "527e66514037ff3840ff54f88f83a6b80cb752a9f4b5d51464d477631ab6beda",
          txStatus: "on chain"
        },
        {
          kind: "remaining",
          label: "Refund and close",
          actor: "Client",
          amount: "8 ADA",
          when: "2026-12-12 02:08:07 UTC",
          why: "Remaining balance returned to the client.",
          tx: "9a5b54172c4f41bd240e1d72e470eaa63eb386c10c09c6306d00615f09683ce5",
          txStatus: "on chain"
        }
      ],
      auditNote:
        "The demo printed the four transaction hashes and amounts for this case, but not the proof text or audit-entry timestamps. Only the recorded facts are shown.",
      audit: []
    },
    backup: {
      tab: "Backup recovery",
      title: "Backup payout after main-key loss",
      amount: "4 ADA",
      subtitle: "Separate wallet + separate mnemonic · guardian required",
      note:
        "The without-guardian refusal is from the cheat suite (a separate escrow). The clean recovery case released 4 ADA and wrote the fixed audit reason. The clean case's earlier lock/proof hashes were not printed by the harness, so they are not invented here.",
      steps: [
        {
          kind: "refused",
          label: "Backup payout refused",
          actor: "Client",
          amount: "1 ADA",
          when: "2026-12-12 01:56:50 UTC",
          why: "No guardian co-signature; the backup path always needs one.",
          tx: "c53bbce5a79e608452138e9afb60b913253ad6a25cfd163132f7419cfc98b4e4",
          txStatus: "rejected; not on chain"
        },
        {
          kind: "release",
          label: "Backup payout with guardian",
          actor: "Guardian",
          amount: "4 ADA",
          when: "2026-12-12 01:57:40 UTC",
          why: "Key-loss recovery; guardian co-signed.",
          tx: "c9b1d184f8afda5808077ea733c0097d654836bca45cc7ce50ae18006b8ff469",
          txStatus: "on chain"
        }
      ],
      auditNote:
        "The audit actor is the signing guardian. The validator fixes the action and the reason, so this cannot be logged as an ordinary release.",
      audit: [
        {
          action: "release_backup",
          actor: "guardian",
          amount: "4 ADA",
          when: "2026-12-12 01:57:40 UTC (tx block)",
          detail: "backup payout — main address lost"
        }
      ]
    }
  },

  tests: {
    build: "Aiken build: 0 errors, 0 warnings · tsc: exit 0",
    aiken: {
      total: 26,
      passed: 26,
      escrow: 19,
      giftcard: 7,
      errors: 0,
      warnings: 0
    },
    vitest: {
      total: 35,
      passed: 34,
      failed: 1,
      guard: 15,
      escrow: 10,
      contract: 3,
      settings: 6,
      integration: 1
    },
    failure: {
      file: "contract.integration.test.ts",
      test: "GiftCard + Settings on a Yaci devnet > redeems only while the protocol is not paused",
      error: 'HTTP 500 · {"status":false,"message":"Topup failed"}',
      detail:
        "The gift-card faucet top-up returns HTTP 500 Topup failed on this Yaci build. The top-level `just test` exits 1 for this one known reason; the devnet smoke-test recipe is not reached. Nothing is skipped or removed."
    }
  }
};
