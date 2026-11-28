// Deploy LIVE AutoPay Reactive (Tahap 3): RSC di Lasna (jalur RAW — ethers kirim ke
// lasna-rpc gagal "could not coalesce error", lihat BUILD-STATUS §10) + MockERC20 &
// AutoPayVault di Sepolia (ethers, sehat) + wiring + demo plan ujung-ke-ujung.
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
const CRON100_TOPIC = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70n;
const PAYEE = "0x36384443492a0c408edea15ce3f463f2b8989c03"; // wallet agent lama (pensiun) — penerima demo, masih milik kita
const RSC_FUND = ethers.parseEther("2");
const VAULT_FUND = ethers.parseEther("0.02");
const PLAN_CREDIT = ethers.parseEther("0.25");
const MINT_AMOUNT = 1000000000n; // 1.000 tUSDC (6 desimal)
const DEPOSIT_AMOUNT = 200000000n; // 200 tUSDC
const PAY_AMOUNT = 25000000n; // 25 tUSDC per pembayaran
const PLAN_INTERVAL = 60n; // detik (= MIN_INTERVAL vault)
const PLAN_CAP = 75000000n; // 75 tUSDC = 3 pembayaran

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
  const sepBal = await sepolia.getBalance(sepWallet.address);
  const lasnaBal = BigInt(await rawRpc("eth_getBalance", [sepWallet.address, "latest"]));
  console.log("Saldo Sepolia (ETH):", ethers.formatEther(sepBal), "| Lasna (lREACT):", ethers.formatEther(lasnaBal));
  if (sepBal < ethers.parseEther("0.05")) throw new Error("Sepolia kurang dari 0,05 ETH");
  if (lasnaBal < ethers.parseEther("2.4")) throw new Error("Lasna kurang dari 2,4 lREACT");

  const result = { wallet: sepWallet.address, steps: {} };

  // 1. Deploy AutoPayReactive (Lasna, RAW), subscribe Cron100, didanai 2 lREACT
  const rscArt = loadArtifact("AutoPayReactive");
  const rscFactory = new ethers.ContractFactory(rscArt.abi, rscArt.bytecode);
  const rscDeploy = await rscFactory.getDeployTransaction(CRON100_TOPIC);
  const rscSent = await sendLasna(offlineWallet, { data: rscDeploy.data, value: RSC_FUND });
  const rscAddr = rscSent.receipt.contractAddress;
  console.log("AutoPayReactive:", rscAddr, "deployTx:", rscSent.hash);
  result.steps.rsc = { address: rscAddr, deployTx: rscSent.hash, fundedWei: RSC_FUND.toString(), cronTopic0: "0x" + CRON100_TOPIC.toString(16) };

  // 2. Deploy MockERC20 (Sepolia)
  const tokArt = loadArtifact("MockERC20");
  const tokFactory = new ethers.ContractFactory(tokArt.abi, tokArt.bytecode, sepWallet);
  const tok = await tokFactory.deploy();
  const tokTx = tok.deploymentTransaction().hash;
  await tok.waitForDeployment();
  const tokAddr = await tok.getAddress();
  console.log("MockERC20 (tUSDC):", tokAddr, "deployTx:", tokTx);
  result.steps.token = { address: tokAddr, deployTx: tokTx };

  // 3. Deploy AutoPayVault (Sepolia), callbackSender = RSC, didanai 0,02 ETH
  const vaultArt = loadArtifact("AutoPayVault");
  const vaultFactory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, sepWallet);
  const vault = await vaultFactory.deploy(CALLBACK_PROXY_SEPOLIA, rscAddr, { value: VAULT_FUND });
  const vaultTx = vault.deploymentTransaction().hash;
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  console.log("AutoPayVault:", vaultAddr, "deployTx:", vaultTx);
  result.steps.vault = { address: vaultAddr, deployTx: vaultTx, fundedWei: VAULT_FUND.toString() };

  // 4. RSC.setVault(vault) (Lasna, RAW) — subscribe PlanCreated/PlanCancelled
  const rscIface = new ethers.Interface(rscArt.abi);
  const setSent = await sendLasna(offlineWallet, { to: rscAddr, data: rscIface.encodeFunctionData("setVault", [vaultAddr]), value: 0n });
  console.log("setVault tx:", setSent.hash);
  result.steps.setVault = { tx: setSent.hash };

  // 5. Alur user di Sepolia: mint -> approve -> deposit -> createPlan
  const token = new ethers.Contract(tokAddr, tokArt.abi, sepWallet);
  const vaultC = new ethers.Contract(vaultAddr, vaultArt.abi, sepWallet);
  const payeeBefore = await token.balanceOf(PAYEE);
  let tx = await token.mint(sepWallet.address, MINT_AMOUNT);
  await tx.wait();
  tx = await token.approve(vaultAddr, DEPOSIT_AMOUNT);
  await tx.wait();
  tx = await vaultC.deposit(tokAddr, DEPOSIT_AMOUNT);
  await tx.wait();
  console.log("deposit beres:", DEPOSIT_AMOUNT.toString());
  tx = await vaultC.createPlan(PAYEE, tokAddr, PAY_AMOUNT, PLAN_INTERVAL, PLAN_CAP);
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

  // 6. Tunggu RSC mendaftarkan rencana (PlanCreated -> react di Lasna)
  let registered = false;
  for (let i = 0; i < 60 && !registered; i++) {
    const [count] = await lasnaCall(rscIface, rscAddr, "planCount");
    if (count >= 1n) registered = true;
    else await sleep(5000);
  }
  if (!registered) throw new Error("RSC belum mendaftarkan rencana dalam ±5 menit");
  console.log("RSC mendaftarkan rencana OK");
  result.steps.planRegistered = { status: "OK" };

  // 7. fundPlan (Lasna, RAW) — kredit eksekusi per-rencana
  const fundSent = await sendLasna(offlineWallet, { to: rscAddr, data: rscIface.encodeFunctionData("fundPlan", [planId]), value: PLAN_CREDIT });
  console.log("fundPlan tx:", fundSent.hash);
  result.steps.fundPlan = { tx: fundSent.hash, creditWei: PLAN_CREDIT.toString() };

  // 8. Tunggu eksekusi: saldo token payee naik sebesar PAY_AMOUNT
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
  console.log("PEMBAYARAN TEREKSEKUSI — payee menerima", PAY_AMOUNT.toString(), "tUSDC-units; bukti:", JSON.stringify(executed.paymentExecutedLogs));
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log("Selesai. Bukti lengkap di", RESULT_FILE);
}

main().catch((e) => fail("main", e));
