// Resume deploy AutoPay (langkah 3-8): RSC + token SUDAH terdeploy di run pertama
// (RSC Lasna 0x97c7ff6..., token Sepolia 0xbE2872...). Deploy vault GAGAL di run
// pertama karena skrip mengirim value ke constructor NON-payable — perbaikan:
// deploy value 0, lalu danai vault via transfer biasa (receive() dari AbstractPayer).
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
const CALLBACK_PROXY_SEPOLIA = "0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4";
const RSC_ADDR = "0x97c7ff6ba1D8E00120b1fd03f93cdd4271Ab7d14";
const RSC_TX = "0x708a9bb28b5094683527e2fef3e637ccf56b2fba34bb450c65552b83fd05e456";
const TOK_ADDR = "0xbE28725548f899F1e9322Be1DB8A8485014129ce";
const TOK_TX = "0xa9b7ac9f62d0330c20bf33c9be168afbf5b8e660547dfeacaf2d66dfb5b26dde";
const PAYEE = "0x36384443492a0c408edea15ce3f463f2b8989c03";
const VAULT_FUND = ethers.parseEther("0.02");
const PLAN_CREDIT = ethers.parseEther("0.25");
const MINT_AMOUNT = 1000000000n;
const DEPOSIT_AMOUNT = 200000000n;
const PAY_AMOUNT = 25000000n;
const PLAN_INTERVAL = 60n;
const PLAN_CAP = 75000000n;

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
async function rawRpc(method, params) {
  const r = await fetch(LASNA_RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method} error: ${JSON.stringify(j.error).slice(0, 300)}`);
  return j.result;
}
async function sendLasna(wallet, txFields) {
  const nonce = Number(await rawRpc("eth_getTransactionCount", [wallet.address, "pending"]));
  let gasPrice = BigInt(await rawRpc("eth_gasPrice", []));
  if (gasPrice === 0n) gasPrice = 1000000000n;
  const tx = { chainId: LASNA_CHAIN_ID, nonce, gasPrice, ...txFields };
  if (!tx.gasLimit) {
    const est = BigInt(await rawRpc("eth_estimateGas", [{ from: wallet.address, to: tx.to ?? undefined, data: tx.data, value: tx.value ? "0x" + tx.value.toString(16) : undefined }]));
    tx.gasLimit = (est * 140n) / 100n;
  }
  const signed = await wallet.signTransaction(tx);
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
}
async function lasnaCall(iface, to, fn, args = []) {
  const data = iface.encodeFunctionData(fn, args);
  const out = await rawRpc("eth_call", [{ to, data }, "latest"]);
  return iface.decodeFunctionResult(fn, out);
}

async function main() {
  const sepolia = new ethers.JsonRpcProvider(SEPOLIA_RPC);
  const sepWallet = new ethers.Wallet(PRIVATE_KEY, sepolia);
  const offlineWallet = new ethers.Wallet(PRIVATE_KEY);
  if (sepWallet.address.toLowerCase() !== String(EXPECTED_ADDRESS).toLowerCase()) throw new Error("alamat kunci tidak cocok");
  console.log("Wallet agent:", sepWallet.address);
  if ((await sepolia.getCode(RSC_ADDR)) === "0x" && false) throw new Error("RSC tidak ditemukan");
  const result = {
    wallet: sepWallet.address,
    steps: {
      rsc: { address: RSC_ADDR, deployTx: RSC_TX, fundedWei: ethers.parseEther("2").toString(), cronTopic0: "0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70" },
      token: { address: TOK_ADDR, deployTx: TOK_TX },
    },
  };

  // 3'. Deploy AutoPayVault (Sepolia) value 0 + danai via transfer
  const vaultArt = loadArtifact("AutoPayVault");
  const vaultFactory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, sepWallet);
  const vault = await vaultFactory.deploy(CALLBACK_PROXY_SEPOLIA, RSC_ADDR);
  const vaultTx = vault.deploymentTransaction().hash;
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  console.log("AutoPayVault:", vaultAddr, "deployTx:", vaultTx);
  const fundTx = await sepWallet.sendTransaction({ to: vaultAddr, value: VAULT_FUND });
  await fundTx.wait();
  console.log("vault didanai 0,02 ETH, tx:", fundTx.hash);
  result.steps.vault = { address: vaultAddr, deployTx: vaultTx, fundedWei: VAULT_FUND.toString(), fundTx: fundTx.hash };

  // 4. RSC.setVault(vault) (Lasna, RAW)
  const rscArt = loadArtifact("AutoPayReactive");
  const rscIface = new ethers.Interface(rscArt.abi);
  const setSent = await sendLasna(offlineWallet, { to: RSC_ADDR, data: rscIface.encodeFunctionData("setVault", [vaultAddr]), value: 0n });
  console.log("setVault tx:", setSent.hash);
  result.steps.setVault = { tx: setSent.hash };

  // 5. Alur user: mint -> approve -> deposit -> createPlan
  const tokArt = loadArtifact("MockERC20");
  const token = new ethers.Contract(TOK_ADDR, tokArt.abi, sepWallet);
  const vaultC = new ethers.Contract(vaultAddr, vaultArt.abi, sepWallet);
  const payeeBefore = await token.balanceOf(PAYEE);
  let tx = await token.mint(sepWallet.address, MINT_AMOUNT);
  await tx.wait();
  tx = await token.approve(vaultAddr, DEPOSIT_AMOUNT);
  await tx.wait();
  tx = await vaultC.deposit(TOK_ADDR, DEPOSIT_AMOUNT);
  await tx.wait();
  console.log("deposit beres");
  tx = await vaultC.createPlan(PAYEE, TOK_ADDR, PAY_AMOUNT, PLAN_INTERVAL, PLAN_CAP);
  const planReceipt = await tx.wait();
  let planId = null;
  for (const log of planReceipt.logs) {
    try {
      const parsed = vaultC.interface.parseLog(log);
      if (parsed && parsed.name === "PlanCreated") planId = parsed.args.planId;
    } catch {}
  }
  if (planId === null) throw new Error("PlanCreated tidak ditemukan di receipt");
  console.log("createPlan tx:", tx.hash, "planId:", planId.toString());
  result.steps.plan = { planId: planId.toString(), createTx: tx.hash, payee: PAYEE, amount: PAY_AMOUNT.toString(), interval: PLAN_INTERVAL.toString(), cap: PLAN_CAP.toString(), deposit: DEPOSIT_AMOUNT.toString() };

  // 6. Tunggu RSC mendaftarkan rencana
  let registered = false;
  for (let i = 0; i < 60 && !registered; i++) {
    const [count] = await lasnaCall(rscIface, RSC_ADDR, "planCount");
    if (count >= 1n) registered = true;
    else await sleep(5000);
  }
  if (!registered) throw new Error("RSC belum mendaftarkan rencana dalam ±5 menit");
  console.log("RSC mendaftarkan rencana OK");
  result.steps.planRegistered = { status: "OK" };

  // 7. fundPlan (Lasna, RAW)
  const fundSent = await sendLasna(offlineWallet, { to: RSC_ADDR, data: rscIface.encodeFunctionData("fundPlan", [planId]), value: PLAN_CREDIT });
  console.log("fundPlan tx:", fundSent.hash);
  result.steps.fundPlan = { tx: fundSent.hash, creditWei: PLAN_CREDIT.toString() };

  // 8. Tunggu eksekusi pembayaran
  let executed = null;
  for (let i = 0; i < 150 && !executed; i++) {
    const now = await token.balanceOf(PAYEE);
    if (now >= payeeBefore + PAY_AMOUNT) {
      const logs = await sepolia.getLogs({ address: vaultAddr, topics: [ethers.id("PaymentExecuted(uint256,address,uint256,uint256)")], fromBlock: planReceipt.blockNumber, toBlock: "latest" });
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
