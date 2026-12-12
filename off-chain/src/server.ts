/**
 * One-page demo UI for the milestone escrow on the local Yaci devnet.
 *
 *   npm run ui        (or `just ui` from the repo root)
 *   open http://localhost:8091
 *
 * Port 8090 is left alone: it is where Yaci's cardano-submit-api listens.
 *
 * The server holds the devnet's demo wallets (derived from the same mnemonic
 * as `npm run demo`: treasurer/builder/guardian/operator) plus a backup payout
 * wallet derived from its own separate mnemonic, so the page needs no browser
 * wallet. Every action builds, signs and submits a real transaction; the
 * guardian co-signs releases above the threshold and every backup payout
 * automatically. Devnet-only: these keys are the public demo mnemonic.
 */
import { readFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditRows,
  EscrowContract,
  parseUtxoDatum,
  type EscrowDatum,
  type EscrowState,
} from "./escrow.js";
import {
  connectDevnet,
  devnetRole,
  fundDevnetRoles,
  lovelaceOf,
  type Devnet,
  type Role,
} from "./devnet.js";
import { waitForTx, type ChainProvider } from "./node.js";

const PORT = Number(process.env.PORT ?? 8091);
const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "web");

const text = (hex: string): string => {
  try {
    return Buffer.from(hex, "hex").toString("utf8");
  } catch {
    return hex;
  }
};

type App = {
  devnet: Devnet;
  provider: ChainProvider;
  escrow: EscrowContract;
  scriptAddress: string;
  treasury: Role;
  builder: Role;
  guardian: Role;
  backup: Role;
  operator: Role;
  activeRef?: string;
};

let app: App;

const refOf = (state: EscrowState): string =>
  `${state.utxo.input.txHash}#${state.utxo.input.outputIndex}`;

async function listEscrows(): Promise<EscrowState[]> {
  const utxos = await app.provider.fetchAddressUTxOs(app.scriptAddress);
  const states: EscrowState[] = [];
  for (const utxo of utxos) {
    if (utxo.output.plutusData === undefined) continue;
    try {
      states.push({
        utxo,
        lovelace: lovelaceOf(utxo),
        datum: parseUtxoDatum(utxo),
      });
    } catch {
      // A leftover UTxO with an undecodable datum is not one of ours.
    }
  }
  return states;
}

/** The escrow this session acts on: the remembered one, else the most recent. */
async function activeState(): Promise<EscrowState | undefined> {
  const escrows = await listEscrows();
  const remembered = escrows.find((s) => refOf(s) === app.activeRef);
  if (remembered !== undefined) return remembered;
  if (escrows.length === 0) return undefined;
  const newest = [...escrows].sort(
    (a, b) => Number(b.datum.audit[0]?.time ?? 0) - Number(a.datum.audit[0]?.time ?? 0),
  )[0]!;
  app.activeRef = refOf(newest);
  return newest;
}

async function stateInTx(txHash: string): Promise<EscrowState | undefined> {
  const utxos = await app.provider.fetchUTxOs(txHash);
  const utxo = utxos.find(
    (u) =>
      u.output.address === app.scriptAddress && u.output.plutusData !== undefined,
  );
  if (utxo === undefined) return undefined;
  const state = {
    utxo,
    lovelace: lovelaceOf(utxo),
    datum: parseUtxoDatum(utxo),
  };
  app.activeRef = refOf(state);
  return state;
}

function serializeDatum(d: EscrowDatum) {
  return {
    client: d.client,
    clientAddress: d.clientAddress,
    builder: d.builder,
    payoutAddress: d.payoutAddress,
    backupPayoutAddress: d.backupPayoutAddress,
    guardians: d.guardians,
    milestone: text(d.milestone),
    locked: Number(d.locked),
    threshold: Number(d.threshold),
    released: Number(d.released),
    remaining: Number(d.locked - d.released),
    frozen: d.frozen,
    audit: auditRows(d).map((row) => ({
      action: row.action,
      actor: row.actor,
      amount: Number(row.amount),
      time: row.time,
      detail: row.detail,
    })),
  };
}

async function snapshot() {
  const state = await activeState();
  const roles = [app.treasury, app.builder, app.guardian, app.backup, app.operator];
  const wallets = [];
  for (const r of roles) {
    const utxos = await app.provider.fetchAddressUTxOs(r.address);
    const balance = utxos.reduce((sum, u) => sum + lovelaceOf(u), 0n);
    wallets.push({ name: r.name, address: r.address, pkh: r.pkh, lovelace: Number(balance) });
  }
  return {
    ok: true,
    scriptAddress: app.scriptAddress,
    backupAddress: app.backup.address,
    wallets,
    escrow: state === undefined
      ? null
      : { lovelace: Number(state.lovelace), datum: serializeDatum(state.datum) },
  };
}

type Handler = (body: Record<string, unknown>) => Promise<unknown>;

const str = (body: Record<string, unknown>, key: string): string => {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`"${key}" is required`);
  }
  return value.trim();
};

const lovelaceField = (body: Record<string, unknown>, key: string): bigint => {
  const value = Number(body[key]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`"${key}" must be a positive number of ADA`);
  }
  return BigInt(Math.round(value * 1_000_000));
};

const recorded = async (txHash: string, extra: Record<string, unknown> = {}) => {
  await waitForTx(app.provider, txHash, app.scriptAddress);
  const state = await stateInTx(txHash);
  return { ok: true, txHash, escrow: state ? serializeDatum(state.datum) : null, ...extra };
};

const handlers: Record<string, Handler> = {
  "/api/create": async (body) => {
    const milestone = str(body, "milestone");
    const locked = lovelaceField(body, "locked");
    const backup =
      typeof body.backupAddress === "string" && body.backupAddress.trim().length > 0
        ? body.backupAddress.trim()
        : app.backup.address;
    const txHash = await app.escrow.createEscrow({
      clientWallet: app.treasury.wallet,
      builderPkh: app.builder.pkh,
      payoutAddress: app.builder.address,
      backupPayoutAddress: backup,
      guardians: [app.guardian.pkh],
      milestone,
      locked,
    });
    return recorded(txHash);
  },
  "/api/proof": async (body) => {
    const state = await activeState();
    if (state === undefined) throw new Error("no escrow yet — create one first");
    const txHash = await app.escrow.submitProof({
      proof: str(body, "proof"),
      builder: app.builder.wallet,
      state,
    });
    return recorded(txHash);
  },
  "/api/release": async (body) => {
    const state = await activeState();
    if (state === undefined) throw new Error("no escrow yet — create one first");
    const amount = lovelaceField(body, "amount");
    const proof = typeof body.proof === "string" ? body.proof.trim() : "";
    const payout = body.payout === "backup" ? "backup" : "main";
    const large = amount > state.datum.threshold;
    const needsGuardian = large || payout === "backup";
    const { txHash, rejected } = await app.escrow.approveRelease({
      amount,
      proof: proof.length > 0 ? proof : "approved via web UI",
      client: app.treasury.wallet,
      guardian: needsGuardian ? app.guardian.wallet : undefined,
      payout,
      state,
    });
    const extra = {
      ...(needsGuardian ? { guardianCoSigned: true } : {}),
      ...(payout === "backup" ? { backupRelease: true } : {}),
    };
    if (rejected !== undefined) {
      throw new Error(`the ledger refused the release: ${rejected}`);
    }
    return recorded(txHash, extra);
  },
  "/api/refund": async (body) => {
    const state = await activeState();
    if (state === undefined) throw new Error("no escrow yet — create one first");
    const txHash = await app.escrow.rejectAndRefund({
      reason: str(body, "reason"),
      client: app.treasury.wallet,
      state,
    });
    await waitForTx(app.provider, txHash, app.treasury.address);
    app.activeRef = undefined;
    return { ok: true, txHash, closed: true, remaining: Number(state.lovelace) };
  },
  "/api/freeze": async (body) => {
    const state = await activeState();
    if (state === undefined) throw new Error("no escrow yet — create one first");
    const txHash = await app.escrow.freeze({
      reason: str(body, "reason"),
      guardian: app.guardian.wallet,
      state,
    });
    return recorded(txHash);
  },
  "/api/unfreeze": async (body) => {
    const state = await activeState();
    if (state === undefined) throw new Error("no escrow yet — create one first");
    const txHash = await app.escrow.unfreeze({
      reason: str(body, "reason"),
      guardian: app.guardian.wallet,
      state,
    });
    return recorded(txHash);
  },
  "/api/fund": async () => {
    const txHash = await fundDevnetRoles(app.devnet, [
      app.treasury,
      app.builder,
      app.guardian,
      app.operator,
    ]);
    return {
      ok: true,
      txHash: txHash ?? null,
      note: txHash ? "role wallets topped up" : "role wallets already funded",
    };
  },
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (raw.length === 0) return resolve({});
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("the request body must be a JSON object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function main(): Promise<void> {
  const devnet = await connectDevnet();
  const treasury = await devnetRole(devnet, "DAO treasurer (client)", 0);
  const builder = await devnetRole(devnet, "builder (grantee)", 1);
  const guardian = await devnetRole(devnet, "guardian", 2);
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
    console.log(`Funded the demo wallets from the genesis key: ${funding}`);
  }

  const escrow = new EscrowContract({
    provider: devnet.provider,
    network: devnet.network,
    payer: operator.wallet,
  });

  app = {
    devnet,
    provider: devnet.provider,
    escrow,
    scriptAddress: escrow.getScripts().address,
    treasury,
    builder,
    guardian,
    backup,
    operator,
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const file = join(WEB_DIR, "index.html");
        if (!existsSync(file)) {
          sendJson(res, 500, { ok: false, error: "web/index.html is missing" });
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(file));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        sendJson(res, 200, await snapshot());
        return;
      }
      const handler = handlers[url.pathname];
      if (req.method === "POST" && handler !== undefined) {
        const body = await readBody(req);
        const result = await handler(body);
        sendJson(res, 200, result);
        return;
      }
      sendJson(res, 404, { ok: false, error: `not found: ${req.method} ${url.pathname}` });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.listen(PORT, () => {
    console.log(`\nMilestone escrow UI: http://localhost:${PORT}`);
    console.log(`Escrow script: ${app.scriptAddress}`);
    console.log(`Treasury: ${treasury.address}`);
    console.log(`Builder:  ${builder.address}`);
    console.log(`Guardian: ${guardian.address}`);
    console.log(`Backup:   ${backup.address}`);
  });
}

main().catch((err) => {
  console.error("UI server failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
