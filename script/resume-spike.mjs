// Resume spike Tahap 1 — langkah 3..7 (langkah 1-2 sudah beres di run sebelumnya:
// PingEmitter Sepolia 0x1969ac9a... tx 0xa2532d...; faucet tx 0x64c498...; Lasna 5.25 lREACT).
// Perbaikan: pengiriman tx di Lasna lewat RAW JSON-RPC (fetch) + tanda tangan offline,
// karena jalur kirim ethers ke RPC Lasna gagal "could not coalesce error" padahal
// estimateGas/eth_call mentah sehat dan tx tidak pernah mendarat (nonce tetap 0).
//
// ATURAN KREDENSIAL KERAS: private key dibaca HANYA via JSON.parse in-process dari
// file kunci {"address","privateKey"}; nilai kunci TIDAK PERNAH dicetak; semua error
// disanitasi (nilai kunci + representasi hex-nya -> [REDACTED]) sebelum ditulis.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const KEY_FILE = process.env.AGENT_KEY_FILE || "/home/hatch/workspace/wallets/agent-evm-base.key";
const RESULT_FILE = path.join(REPO, "spike-result.json");
const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const LASNA_RPC = "https://lasna-rpc.rnk.dev/";
const LASNA_CHAIN_ID = 5318007n;
const CALLBACK_PROXY_SEPOLIA = "0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4";
const EMITTER = "0x1969ac9a8d90c79C752DB2301cCedCB0570c208A";
const EMITTER_TX = "0xa2532d7431815d52fcab12b22ae90ebea8c46dc3c8503ab03e021cffd15894cc";
const FAUCET_TX = "0x64c4984e7286258d43a75b514b7f092d57f3e392b2a2f0943e61f6447ddc1e8f";
const PING_TOPIC0 = ethers.id("Ping(address,uint256)");
const PING_VALUE = 42n;
const RSC_FUND_LREACT = ethers.parseEther("2");
const CALLBACK_FUND_ETH = ethers.parseEther("0.01");

const keyData = JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
const PRIVATE_KEY = keyData.privateKey;
const EXPECTED_ADDRESS = keyData.address;
function sanitize(text) {
  let s = String(text ?? "");
  if (PRIVATE_KEY) {
    const bare = PRIVATE_KEY.replace(/^0x/, "");
    s = s.split(PRIVATE_KEY).join("[REDACTED]").split(bare).join("[REDACTED]");
  }
  return s.slice(0, 500);
}
function fail(stage, err) {
  console.error(`GAGAL di tahap ${stage}: ${sanitize(err?.shortMessage || err?.message || err)}`);
  process.exit(1);
}
function loadArtifact(name) {
  const a = JSON.parse(fs.readFileSync(path.join(REPO, "out", `${name}.sol`, `${name}.json`), "utf8"));
  return { abi: a.abi, bytecode: a.bytecode.object };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rawRpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method} error: ${JSON.stringify(j.error).slice(0, 300)}`);
  return j.result;
}
// Kirim tx bertanda tangan ke Lasna via raw RPC; kembalikan receipt.
async function sendLasna(wallet, txFields) {
  const nonce = Number(await rawRpc(LASNA_RPC, "eth_getTransactionCount", [wallet.address, "pending"]));
  let gasPrice = BigInt(await rawRpc(LASNA_RPC, "eth_gasPrice", []));
  if (gasPrice === 0n) gasPrice = 1000000000n;
  const tx = { chainId: LASNA_CHAIN_ID, nonce, gasPrice, ...txFields };
  if (!tx.gasLimit) {
    const est = BigInt(await rawRpc(LASNA_RPC, "eth_estimateGas", [{ from: wallet.address, to: tx.to ?? undefined, data: tx.data, value: tx.value ? "0x" + tx.value.toString(16) : undefined }]));
    tx.gasLimit = (est * 140n) / 100n;
  }
  const signed = await wallet.signTransaction(tx);
  const hash = await rawRpc(LASNA_RPC, "eth_sendRawTransaction", [signed]);
  for (let i = 0; i < 60; i++) {
    const rc = await rawRpc(LASNA_RPC, "eth_getTransactionReceipt", [hash]);
    if (rc) {
      if (rc.status !== "0x1") throw new Error(`tx ${hash} status ${rc.status}`);
      return { hash, receipt: rc };
    }
    await sleep(3000);
  }
  throw new Error(`receipt timeout untuk ${hash}`);
}

async function main() {
  const sepolia = new ethers.JsonRpcProvider(SEPOLIA_RPC);
  const sepWallet = new ethers.Wallet(PRIVATE_KEY, sepolia);
  const offlineWallet = new ethers.Wallet(PRIVATE_KEY); // hanya untuk tanda tangan Lasna
  if (sepWallet.address.toLowerCase() !== String(EXPECTED_ADDRESS).toLowerCase()) throw new Error("alamat kunci tidak cocok");
  console.log("Wallet agent:", sepWallet.address);

  const result = {
    wallet: sepWallet.address,
    steps: {
      emitter: { address: EMITTER, deployTx: EMITTER_TX },
      faucet: { tx: FAUCET_TX, lasnaBalanceAfter: "5250000000000000000" },
    },
  };

  // Precheck: emitter benar ada di Sepolia
  const code = await sepolia.getCode(EMITTER);
  if (code === "0x") throw new Error("PingEmitter tidak ditemukan di Sepolia");
  console.log("Precheck emitter OK");

  // 3'. Deploy HelloReactive (Lasna) via raw
  const rscArt = loadArtifact("HelloReactive");
  const rscFactory = new ethers.ContractFactory(rscArt.abi, rscArt.bytecode);
  const rscDeploy = await rscFactory.getDeployTransaction(EMITTER, PING_TOPIC0);
  const rscSent = await sendLasna(offlineWallet, { data: rscDeploy.data, value: RSC_FUND_LREACT });
  const rscAddr = rscSent.receipt.contractAddress;
  console.log("HelloReactive:", rscAddr, "deployTx:", rscSent.hash);
  result.steps.rsc = { address: rscAddr, deployTx: rscSent.hash, fundedWei: RSC_FUND_LREACT.toString() };

  // 4. Deploy HelloCallback (Sepolia) via ethers (jalur ini sehat)
  const cbArt = loadArtifact("HelloCallback");
  const cbFactory = new ethers.ContractFactory(cbArt.abi, cbArt.bytecode, sepWallet);
  const cb = await cbFactory.deploy(CALLBACK_PROXY_SEPOLIA, rscAddr, { value: CALLBACK_FUND_ETH });
  const cbDeployTx = cb.deploymentTransaction().hash;
  await cb.waitForDeployment();
  const cbAddr = await cb.getAddress();
  console.log("HelloCallback:", cbAddr, "deployTx:", cbDeployTx);
  result.steps.callback = { address: cbAddr, deployTx: cbDeployTx, fundedWei: CALLBACK_FUND_ETH.toString() };

  // 5'. setRecipient di RSC (Lasna) via raw
  const rscIface = new ethers.Interface(rscArt.abi);
  const setData = rscIface.encodeFunctionData("setRecipient", [cbAddr]);
  const setSent = await sendLasna(offlineWallet, { to: rscAddr, data: setData, value: 0n });
  console.log("setRecipient tx:", setSent.hash);
  result.steps.setRecipient = { tx: setSent.hash };

  // 6. Picu Ping (Sepolia)
  const emitterArt = loadArtifact("PingEmitter");
  const emitterOnSepolia = new ethers.Contract(EMITTER, emitterArt.abi, sepWallet);
  const pingTx = await emitterOnSepolia.ping(PING_VALUE);
  const pingReceipt = await pingTx.wait();
  console.log("ping tx:", pingTx.hash, "block:", pingReceipt.blockNumber);
  result.steps.ping = { tx: pingTx.hash, block: pingReceipt.blockNumber, value: PING_VALUE.toString() };

  // 7. Poll Ponged (Sepolia)
  const cbOnSepolia = new ethers.Contract(cbAddr, cbArt.abi, sepolia);
  const fromBlock = pingReceipt.blockNumber;
  let found = null;
  for (let i = 0; i < 60 && !found; i++) {
    const count = await cbOnSepolia.pongCount();
    if (count >= 1n) {
      const logs = await sepolia.getLogs({ address: cbAddr, topics: [ethers.id("Ponged(address,uint256)")], fromBlock, toBlock: "latest" });
      if (logs.length > 0) found = logs[0];
    }
    if (!found) await sleep(5000);
  }
  if (!found) {
    result.steps.callbackDelivery = { status: "TIMEOUT — Ponged belum tiba dalam ±5 menit" };
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
    console.error("Callback belum tiba; bukti parsial tersimpan.");
    process.exit(3);
  }
  result.steps.callbackDelivery = { status: "DELIVERED", tx: found.transactionHash, block: found.blockNumber };
  console.log("CALLBACK TIBA — tx:", found.transactionHash, "block:", found.blockNumber);
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log("Selesai. Bukti lengkap di", RESULT_FILE);
}

main().catch((e) => fail("main", e));
