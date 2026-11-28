// Langkah terakhir deploy AutoPay: fundPlan (retry nonce tangguh) + tunggu eksekusi.
// Semua langkah sebelumnya SUDAH beres & tercatat (RSC, token, vault, setVault, plan 1
// terdaftar di RSC). Error sebelumnya: RPC Lasna sempat memberi nonce basi (0) —
// di sini nonce = max(latest, pending) dan "nonce too low" di-retry dengan nonce
// yang disebut pesan error node itu sendiri.
//
// ATURAN KREDENSIAL KERAS: private key dibaca HANYA via JSON.parse in-process dari
// file kunci {"address","privateKey"}; nilai kunci TIDAK PERNAH dicetak; semua error
// disanitasi (nilai kunci + hex-nya -> [REDACTED]) sebelum ditulis.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const KEY_FILE = process.env.AGENT_KEY_FILE || "/home/hatch/workspace/wallets/agent-evm-base.key";
const RESULT_FILE = path.join(REPO, "deploy-result.json");
const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const LASNA_RPC = "https://lasna-rpc.rnk.dev/";
const LASNA_CHAIN_ID = 5318007n;
const RSC_ADDR = "0x97c7ff6ba1D8E00120b1fd03f93cdd4271Ab7d14";
const TOK_ADDR = "0xbE28725548f899F1e9322Be1DB8A8485014129ce";
const VAULT_ADDR = "0xaA62b8B7ad8bE8c49262b4D33F0700aACFbe4D31";
const PAYEE = "0x36384443492a0c408edea15ce3f463f2b8989c03";
const PLAN_ID = 1n;
const PAY_AMOUNT = 25000000n;
const PLAN_CREDIT = ethers.parseEther("0.25");

const keyData = JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
const PRIVATE_KEY = keyData.privateKey;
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
async function rawRpc(method, params) {
  const r = await fetch(LASNA_RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method} error: ${JSON.stringify(j.error).slice(0, 400)}`);
  return j.result;
}
async function robustNonce(address) {
  const a = Number(await rawRpc("eth_getTransactionCount", [address, "latest"]));
  const b = Number(await rawRpc("eth_getTransactionCount", [address, "pending"]));
  return Math.max(a, b);
}
async function sendLasnaRobust(wallet, txFields) {
  let gasPrice = BigInt(await rawRpc("eth_gasPrice", []));
  if (gasPrice === 0n) gasPrice = 1000000000n;
  let gasLimit = txFields.gasLimit;
  if (!gasLimit) {
    const est = BigInt(await rawRpc("eth_estimateGas", [{ from: wallet.address, to: txFields.to ?? undefined, data: txFields.data, value: txFields.value ? "0x" + txFields.value.toString(16) : undefined }]));
    gasLimit = (est * 140n) / 100n;
  }
  let nonce = await robustNonce(wallet.address);
  for (let attempt = 0; attempt < 4; attempt++) {
    const signed = await wallet.signTransaction({ chainId: LASNA_CHAIN_ID, nonce, gasPrice, gasLimit, ...txFields });
    try {
      const hash = await rawRpc("eth_sendRawTransaction", [signed]);
      for (let i = 0; i < 60; i++) {
        const rc = await rawRpc("eth_getTransactionReceipt", [hash]);
        if (rc) {
          if (rc.status !== "0x1") throw new Error(`tx ${hash} status ${rc.status}`);
          return { hash, receipt: rc };
        }
        await sleep(3000);
      }
      throw new Error(`receipt timeout untuk ${hash}`);
    } catch (e) {
      const m = /next nonce (\d+)/.exec(String(e?.message || e));
      if (m && attempt < 3) {
        nonce = Number(m[1]);
        console.log("nonce dikoreksi node ->", nonce, "; coba lagi");
        continue;
      }
      throw e;
    }
  }
  throw new Error("sendLasnaRobust: habis percobaan");
}

async function main() {
  const sepolia = new ethers.JsonRpcProvider(SEPOLIA_RPC);
  const sepWallet = new ethers.Wallet(PRIVATE_KEY, sepolia);
  const offlineWallet = new ethers.Wallet(PRIVATE_KEY);
  const result = {
    wallet: sepWallet.address,
    steps: {
      rsc: { address: RSC_ADDR, deployTx: "0x708a9bb28b5094683527e2fef3e637ccf56b2fba34bb450c65552b83fd05e456", fundedWei: ethers.parseEther("2").toString(), cronTopic0: "0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70" },
      token: { address: TOK_ADDR, deployTx: "0xa9b7ac9f62d0330c20bf33c9be168afbf5b8e660547dfeacaf2d66dfb5b26dde" },
      vault: { address: VAULT_ADDR, deployTx: "0x2a890eb64fdd159da113866d93e9c7e5e48d682fbc1c6af81437fda5fdabefb7", fundedWei: ethers.parseEther("0.02").toString(), fundTx: "0x49d24fb59d688def34953f0e05719103a875a70e8f9e9991d7ed2dd581a2ba23" },
      setVault: { tx: "0x0189357f6151a83e456609a944d40d9b6b2e257a6ae933d2ce9ac3c025d2f0db" },
      plan: { planId: "1", createTx: "0x4722a0b4e4d2a99b646df6f6822dbd00192eb27d6c9cb843a489e39793f54626", payee: PAYEE, amount: "25000000", interval: "60", cap: "75000000", deposit: "200000000" },
      planRegistered: { status: "OK" },
    },
  };

  const rscArt = loadArtifact("AutoPayReactive");
  const rscIface = new ethers.Interface(rscArt.abi);
  const fundSent = await sendLasnaRobust(offlineWallet, { to: RSC_ADDR, data: rscIface.encodeFunctionData("fundPlan", [PLAN_ID]), value: PLAN_CREDIT });
  console.log("fundPlan tx:", fundSent.hash);
  result.steps.fundPlan = { tx: fundSent.hash, creditWei: PLAN_CREDIT.toString() };

  const tokArt = loadArtifact("MockERC20");
  const token = new ethers.Contract(TOK_ADDR, tokArt.abi, sepolia);
  const payeeBefore = await token.balanceOf(PAYEE);
  console.log("saldo payee sebelum:", payeeBefore.toString());
  let executed = null;
  for (let i = 0; i < 150 && !executed; i++) {
    const now = await token.balanceOf(PAYEE);
    if (now >= payeeBefore + PAY_AMOUNT) {
      const logs = await sepolia.getLogs({ address: VAULT_ADDR, topics: [ethers.id("PaymentExecuted(uint256,address,uint256,uint256)")], fromBlock: 0, toBlock: "latest" });
      executed = { payeeBalanceAfter: now.toString(), paymentExecutedLogs: logs.map((l) => ({ tx: l.transactionHash, block: l.blockNumber })) };
      break;
    }
    await sleep(5000);
  }
  if (!executed) {
    result.steps.execution = { status: "TIMEOUT — pembayaran belum tereksekusi dalam ±12 menit" };
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
    console.error("Eksekusi belum tiba; bukti parsial tersimpan.");
    process.exit(3);
  }
  result.steps.execution = { status: "EXECUTED", ...executed };
  console.log("PEMBAYARAN TEREKSEKUSI — bukti:", JSON.stringify(executed.paymentExecutedLogs));
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log("Selesai. Bukti lengkap di", RESULT_FILE);
}

main().catch((e) => fail("main", e));
