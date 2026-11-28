// Driver spike Tahap 1 — AutoPay Reactive (hello-world ujung-ke-ujung).
//
// Urutan (mengikuti "Deployment Order" di docs Callback Contracts):
//   0. Precheck saldo Sepolia wallet agent (berhenti bersih kalau 0).
//   1. Deploy PingEmitter di Sepolia.
//   2. Tukar sebagian Sepolia ETH → lREACT lewat kontrak faucet RESMI Reactive
//      (request(address), rate 1 ETH → 100 lREACT, docs Reactive Mainnet/Lasna).
//   3. Deploy HelloReactive di Lasna (didanai lREACT) — subscribe Ping di constructor.
//   4. Deploy HelloCallback di Sepolia (didanai ETH) — proxy resmi + sender = RSC.
//   5. HelloReactive.setRecipient(HelloCallback).
//   6. PingEmitter.ping(42) di Sepolia.
//   7. Poll Ponged di Sepolia → tulis semua bukti ke spike-result.json.
//
// ATURAN KREDENSIAL KERAS: private key dibaca HANYA via JSON.parse in-process dari
// file kunci berformat {"address","privateKey"}. Nilai kunci TIDAK PERNAH dicetak;
// semua output error disanitasi dengan mengganti nilai kunci (dan representasi
// hex-nya) menjadi [REDACTED] sebelum ditulis ke mana pun.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const KEY_FILE = process.env.AGENT_KEY_FILE || "/home/hatch/workspace/wallets/agent-evm-base.key";
const RESULT_FILE = path.join(REPO, "spike-result.json");

const SEPOLIA_RPC = process.env.SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const LASNA_RPC = process.env.LASNA_RPC || "https://lasna-rpc.rnk.dev/";
const SEPOLIA_CHAIN_ID = 11155111n;
const CALLBACK_PROXY_SEPOLIA = "0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4";
const REACTIVE_FAUCET_SEPOLIA = "0x9b9BB25f1A81078C544C829c5EB7822d747Cf434";
const PING_TOPIC0 = ethers.id("Ping(address,uint256)");
const PING_VALUE = 42n;

const FAUCET_SWAP_ETH = ethers.parseEther(process.env.FAUCET_SWAP_ETH || "0.05");
const RSC_FUND_LREACT = ethers.parseEther(process.env.RSC_FUND_LREACT || "2");
const CALLBACK_FUND_ETH = ethers.parseEther(process.env.CALLBACK_FUND_ETH || "0.01");

// --- Muat kredensial in-process (tidak pernah dicetak) ---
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
  const p = path.join(REPO, "out", `${name}.sol`, `${name}.json`);
  const a = JSON.parse(fs.readFileSync(p, "utf8"));
  return { abi: a.abi, bytecode: a.bytecode.object };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sepolia = new ethers.JsonRpcProvider(SEPOLIA_RPC);
  const lasna = new ethers.JsonRpcProvider(LASNA_RPC);
  const sepWallet = new ethers.Wallet(PRIVATE_KEY, sepolia);
  const lasnaWallet = new ethers.Wallet(PRIVATE_KEY, lasna);
  if (sepWallet.address.toLowerCase() !== String(EXPECTED_ADDRESS).toLowerCase()) {
    throw new Error("alamat dari kunci tidak cocok dengan field address di file kunci");
  }
  console.log("Wallet agent:", sepWallet.address);

  const result = { wallet: sepWallet.address, steps: {} };

  // 0. Precheck saldo
  const sepBal = await sepolia.getBalance(sepWallet.address);
  const lasnaBal = await lasna.getBalance(sepWallet.address);
  console.log("Saldo Sepolia (wei):", sepBal.toString());
  console.log("Saldo Lasna (wei):", lasnaBal.toString());
  result.steps.precheck = { sepoliaWei: sepBal.toString(), lasnaWei: lasnaBal.toString() };
  if (sepBal === 0n) {
    console.error("Saldo Sepolia 0 — isi dulu dari faucet testnet publik, lalu jalankan ulang skrip ini.");
    process.exit(2);
  }

  // 1. Deploy PingEmitter (Sepolia)
  const emitterArt = loadArtifact("PingEmitter");
  const emitterFactory = new ethers.ContractFactory(emitterArt.abi, emitterArt.bytecode, sepWallet);
  const emitter = await emitterFactory.deploy();
  const emitterDeployTx = emitter.deploymentTransaction().hash;
  await emitter.waitForDeployment();
  const emitterAddr = await emitter.getAddress();
  console.log("PingEmitter:", emitterAddr, "deployTx:", emitterDeployTx);
  result.steps.emitter = { address: emitterAddr, deployTx: emitterDeployTx };

  // 2. Tukar ETH Sepolia → lREACT via faucet resmi Reactive (kalau saldo Lasna kurang)
  if (lasnaBal < RSC_FUND_LREACT) {
    const faucet = new ethers.Contract(
      REACTIVE_FAUCET_SEPOLIA,
      ["function request(address) payable"],
      sepWallet
    );
    const tx = await faucet.request(sepWallet.address, { value: FAUCET_SWAP_ETH });
    await tx.wait();
    console.log("Faucet request tx:", tx.hash);
    result.steps.faucet = { tx: tx.hash, ethSent: FAUCET_SWAP_ETH.toString() };
    // Tunggu lREACT tiba di Lasna
    for (let i = 0; i < 40; i++) {
      const b = await lasna.getBalance(sepWallet.address);
      if (b >= RSC_FUND_LREACT) break;
      await sleep(5000);
    }
    const b2 = await lasna.getBalance(sepWallet.address);
    console.log("Saldo Lasna setelah faucet (wei):", b2.toString());
    result.steps.faucet.lasnaBalanceAfter = b2.toString();
    if (b2 < RSC_FUND_LREACT) throw new Error("lREACT belum cukup setelah faucet request");
  }

  // 3. Deploy HelloReactive (Lasna), didanai lREACT
  const rscArt = loadArtifact("HelloReactive");
  const rscFactory = new ethers.ContractFactory(rscArt.abi, rscArt.bytecode, lasnaWallet);
  const rsc = await rscFactory.deploy(emitterAddr, PING_TOPIC0, { value: RSC_FUND_LREACT });
  const rscDeployTx = rsc.deploymentTransaction().hash;
  await rsc.waitForDeployment();
  const rscAddr = await rsc.getAddress();
  console.log("HelloReactive:", rscAddr, "deployTx:", rscDeployTx);
  result.steps.rsc = { address: rscAddr, deployTx: rscDeployTx, fundedWei: RSC_FUND_LREACT.toString() };

  // 4. Deploy HelloCallback (Sepolia), didanai ETH
  const cbArt = loadArtifact("HelloCallback");
  const cbFactory = new ethers.ContractFactory(cbArt.abi, cbArt.bytecode, sepWallet);
  const cb = await cbFactory.deploy(CALLBACK_PROXY_SEPOLIA, rscAddr, { value: CALLBACK_FUND_ETH });
  const cbDeployTx = cb.deploymentTransaction().hash;
  await cb.waitForDeployment();
  const cbAddr = await cb.getAddress();
  console.log("HelloCallback:", cbAddr, "deployTx:", cbDeployTx);
  result.steps.callback = { address: cbAddr, deployTx: cbDeployTx, fundedWei: CALLBACK_FUND_ETH.toString() };

  // 5. setRecipient di RSC (Lasna)
  const rscOnLasna = new ethers.Contract(rscAddr, rscArt.abi, lasnaWallet);
  const setTx = await rscOnLasna.setRecipient(cbAddr);
  await setTx.wait();
  console.log("setRecipient tx:", setTx.hash);
  result.steps.setRecipient = { tx: setTx.hash };

  // 6. Picu event Ping (Sepolia)
  const emitterOnSepolia = new ethers.Contract(emitterAddr, emitterArt.abi, sepWallet);
  const pingTx = await emitterOnSepolia.ping(PING_VALUE);
  const pingReceipt = await pingTx.wait();
  console.log("ping tx:", pingTx.hash, "block:", pingReceipt.blockNumber);
  result.steps.ping = { tx: pingTx.hash, block: pingReceipt.blockNumber, value: PING_VALUE.toString() };

  // 7. Poll Ponged di Sepolia (callback dari Reactive Signer via proxy)
  const cbOnSepolia = new ethers.Contract(cbAddr, cbArt.abi, sepolia);
  const fromBlock = pingReceipt.blockNumber;
  let found = null;
  for (let i = 0; i < 60 && !found; i++) {
    const count = await cbOnSepolia.pongCount();
    if (count >= 1n) {
      const logs = await sepolia.getLogs({
        address: cbAddr,
        topics: [ethers.id("Ponged(address,uint256)")],
        fromBlock,
        toBlock: "latest",
      });
      if (logs.length > 0) found = logs[0];
    }
    if (!found) await sleep(5000);
  }
  if (!found) {
    result.steps.callbackDelivery = { status: "TIMEOUT — Ponged belum tiba dalam ±5 menit" };
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
    console.error("Callback belum tiba dalam batas poll. Bukti parsial tersimpan di spike-result.json");
    process.exit(3);
  }
  result.steps.callbackDelivery = {
    status: "DELIVERED",
    tx: found.transactionHash,
    block: found.blockNumber,
  };
  console.log("CALLBACK TIBA — tx:", found.transactionHash, "block:", found.blockNumber);

  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log("Selesai. Bukti lengkap di", RESULT_FILE);
}

main().catch((e) => fail("main", e));
