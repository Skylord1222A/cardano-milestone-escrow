/**
 * Local-devnet plumbing shared by the demo and the web UI.
 *
 * Roles derive from one mnemonic (generated into the gitignored .env.local on
 * first use). The devnet's built-in faucet endpoint answers "Topup failed"
 * (HTTP 500) on this Yaci build, so role wallets are funded with a plain
 * transaction from the genesis key's enterprise address.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  deserializeAddress,
  MeshWallet,
  output,
  serializeAddressObj,
  TxBuilder,
  type NetworkInput,
  type UTxO,
} from "@meshsdk/core";
import { walletPkh } from "./escrow.js";
import {
  createProvider,
  loadEnv,
  resolveNetwork,
  waitForTx,
  type ChainProvider,
  type GiftCardEnv,
} from "./node.js";

export const ADA = 1_000_000n;

export const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

export const ada = (lovelace: bigint): string =>
  `${Number(lovelace) / 1e6} ADA`;

export type Role = {
  name: string;
  wallet: MeshWallet;
  address: string;
  pkh: string;
};

export type Devnet = {
  env: GiftCardEnv;
  provider: ChainProvider;
  network: NetworkInput;
  /**
   * A second, independent mnemonic for the backup payout wallet. It lives in
   * the gitignored .env.local next to MNEMONIC, so losing the demo mnemonic
   * (the "main" key) does not also lose the recovery address.
   */
  backupMnemonic: string[];
};

function ensureLocalMnemonic(name: string): void {
  const path = ".env.local";
  if (existsSync(path) && new RegExp(`^${name}=`, "m").test(readFileSync(path, "utf-8"))) {
    return;
  }
  const prior = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const sep = prior.length > 0 && !prior.endsWith("\n") ? "\n" : "";
  writeFileSync(path, `${sep}${name}=${(MeshWallet.brew() as string[]).join(" ")}\n`, {
    flag: "a",
  });
  console.log(`Generated ${name} in off-chain/.env.local (gitignored).`);
}

export function ensureDevnetMnemonic(): void {
  ensureLocalMnemonic("MNEMONIC");
}

/** Generate the backup wallet's own phrase, separate from MNEMONIC. */
export function ensureBackupMnemonic(): void {
  ensureLocalMnemonic("BACKUP_MNEMONIC");
}

/** Connect to the Yaci devnet named by ../.env (INDEXER_URL). */
export async function connectDevnet(): Promise<Devnet> {
  ensureDevnetMnemonic();
  ensureBackupMnemonic();
  const result = loadEnv();
  if (!result.ok) {
    throw new Error(`Missing configuration: ${result.missing.join(", ")}`);
  }
  const env = result.env;
  if (env.provider.kind !== "yaci") {
    throw new Error(
      "This needs the local Yaci devnet: set INDEXER_URL in ../.env",
    );
  }
  const backupRaw = (process.env.BACKUP_MNEMONIC ?? "").trim();
  if (backupRaw.length === 0) {
    throw new Error("BACKUP_MNEMONIC is missing from off-chain/.env.local");
  }
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  return {
    env,
    provider,
    network,
    backupMnemonic: backupRaw.split(/\s+/),
  };
}

export async function devnetRole(
  devnet: Devnet,
  name: string,
  accountIndex: number,
  mnemonic: string[] = devnet.env.mnemonic,
): Promise<Role> {
  const wallet = new MeshWallet({
    networkId: devnet.env.networkId,
    fetcher: devnet.provider,
    submitter: devnet.provider,
    key: { type: "mnemonic", words: mnemonic },
    accountIndex,
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { name, wallet, address, pkh: await walletPkh(wallet) };
}

/** The genesis key's enterprise address (Mesh derives a base address from it). */
async function genesisFunder(
  devnet: Devnet,
): Promise<{ wallet: MeshWallet; address: string }> {
  const skey =
    process.env.YACI_GENESIS_SKEY ??
    join(
      homedir(),
      ".yaci-cli/local-clusters/default/default-keys/utxo-keys/utxo1.skey",
    );
  if (!existsSync(skey)) {
    throw new Error(`genesis key not found at ${skey}`);
  }
  const cborHex = JSON.parse(readFileSync(skey, "utf-8")).cborHex as string;
  const wallet = new MeshWallet({
    networkId: devnet.env.networkId,
    fetcher: devnet.provider,
    submitter: devnet.provider,
    key: { type: "cli", payment: cborHex },
  });
  await wallet.init();
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  const address = serializeAddressObj(
    {
      constructor: 0,
      fields: [
        { constructor: 0, fields: [{ bytes: pubKeyHash }] },
        { constructor: 1, fields: [] },
      ],
    },
    devnet.env.networkId,
  );
  return { wallet, address };
}

/**
 * Top up any role below 800 ADA with 1000 ADA from the genesis key, one
 * transaction for all of them. Returns the funding tx hash when it paid.
 */
export async function fundDevnetRoles(
  devnet: Devnet,
  roles: Role[],
): Promise<string | undefined> {
  const targets: Array<{ address: string; lovelace: bigint }> = [];
  for (const r of roles) {
    const utxos = await devnet.provider.fetchAddressUTxOs(r.address);
    const total = utxos.reduce((sum, u) => sum + lovelaceOf(u), 0n);
    if (total < 800n * ADA) {
      targets.push({ address: r.address, lovelace: 1000n * ADA });
    }
  }
  if (targets.length === 0) return undefined;

  const funder = await genesisFunder(devnet);
  const builder = new TxBuilder({
    network: devnet.network,
    provider: devnet.provider,
  });
  const built = await builder.build(
    targets.map((t, i) =>
      output({
        address: t.address,
        value: { lovelace: t.lovelace },
        label: `fund-${i}`,
      }),
    ),
    { payer: funder.address },
  );
  await built.sign({ signers: [funder.wallet] });
  await built.submit();
  await waitForTx(devnet.provider, built.txHash);
  return built.txHash;
}
