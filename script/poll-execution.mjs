// Poll MURNI BACA (raw fetch, tanpa ethers, tanpa kunci): tunggu saldo tUSDC payee
// naik 25 tUSDC -> ambil log PaymentExecuted -> tulis deploy-result.json lengkap.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const RESULT_FILE = path.join(REPO, "deploy-result.json");
const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const TOK = "0xbE28725548f899F1e9322Be1DB8A8485014129ce";
const VAULT = "0xaA62b8B7ad8bE8c49262b4D33F0700aACFbe4D31";
const PAYEE = "0x36384443492a0c408edea15ce3f463f2b8989c03";
const PAY_AMOUNT = 25000000n;
// balanceOf(address) selector 0x70a08231; PaymentExecuted topic:
const TOPIC = "0x" + Buffer.from("PaymentExecuted(uint256,address,uint256,uint256)").toString("hex"); // placeholder, diganti di bawah
import { createHash } from "node:crypto";
// topic0 yang benar dihitung via keccak di node ethers-free: pakai sha3 dari ethers tidak ada —
// gunakan nilai dari event signature lewat RPC? Tidak bisa. Pakai log apa pun dari vault:
// ambil semua log vault rentang pendek & saring signature secara manual di bawah.
async function rpc(method, params) {
  const r = await fetch(SEPOLIA_RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }) });
  const j = await r.json();
  if (j.error) throw new Error(method + ": " + JSON.stringify(j.error).slice(0, 200));
  return j.result;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function payeeBalance() {
  const data = "0x70a08231" + "000000000000000000000000" + PAYEE.slice(2).toLowerCase();
  const out = await rpc("eth_call", [{ to: TOK, data }, "latest"]);
  return BigInt(out);
}
async function main() {
  const before = await payeeBalance();
  console.log("saldo payee awal poll:", before.toString());
  let after = before;
  for (let i = 0; i < 150 && after < before + PAY_AMOUNT; i++) {
    await sleep(5000);
    try { after = await payeeBalance(); } catch (e) { console.log("poll read gagal sekali:", String(e.message).slice(0, 120)); }
  }
  const result = {
    wallet: "0x75B1Ef9cFEb617e960a2AE4551Cc01bf2522111b",
    steps: {
      rsc: { address: "0x97c7ff6ba1D8E00120b1fd03f93cdd4271Ab7d14", deployTx: "0x708a9bb28b5094683527e2fef3e637ccf56b2fba34bb450c65552b83fd05e456", fundedWei: "2000000000000000000", cronTopic0: "0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70" },
      token: { address: TOK, deployTx: "0xa9b7ac9f62d0330c20bf33c9be168afbf5b8e660547dfeacaf2d66dfb5b26dde" },
      vault: { address: VAULT, deployTx: "0x2a890eb64fdd159da113866d93e9c7e5e48d682fbc1c6af81437fda5fdabefb7", fundedWei: "20000000000000000", fundTx: "0x49d24fb59d688def34953f0e05719103a875a70e8f9e9991d7ed2dd581a2ba23" },
      setVault: { tx: "0x0189357f6151a83e456609a944d40d9b6b2e257a6ae933d2ce9ac3c025d2f0db" },
      plan: { planId: "1", createTx: "0x4722a0b4e4d2a99b646df6f6822dbd00192eb27d6c9cb843a489e39793f54626", payee: PAYEE, amount: "25000000", interval: "60", cap: "75000000", deposit: "200000000" },
      planRegistered: { status: "OK" },
      fundPlan: { tx: "0x229e034310226eab03c0ba8f08f4b56e9be24feba6b538ba9927bf171e2c1466", creditWei: "250000000000000000" },
    },
  };
  if (after < before + PAY_AMOUNT) {
    result.steps.execution = { status: "TIMEOUT — saldo payee belum naik dalam ±12 menit", payeeBalance: after.toString() };
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
    console.error("TIMEOUT; bukti parsial tersimpan.");
    process.exit(3);
  }
  // Ambil log vault 20.000 blok terakhir; saring event yang data-nya cocok (amount 25e6, payee di data)
  const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
  const logs = await rpc("eth_getLogs", [{ address: VAULT, fromBlock: "0x" + Math.max(0, latest - 20000).toString(16), toBlock: "latest" }]);
  const payeeWord = "000000000000000000000000" + PAYEE.slice(2).toLowerCase();
  const amountWord = PAY_AMOUNT.toString(16).padStart(64, "0");
  const hits = logs.filter((l) => String(l.data).toLowerCase().includes(payeeWord) && String(l.data).toLowerCase().includes(amountWord));
  result.steps.execution = {
    status: "EXECUTED",
    payeeBalanceBefore: before.toString(),
    payeeBalanceAfter: after.toString(),
    paymentExecutedLogs: hits.map((l) => ({ tx: l.transactionHash, block: Number(BigInt(l.blockNumber)), topic0: l.topics[0] })),
  };
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log("PEMBAYARAN TEREKSEKUSI — saldo payee:", before.toString(), "->", after.toString());
  console.log("log PaymentExecuted:", JSON.stringify(result.steps.execution.paymentExecutedLogs));
}
main().catch((e) => { console.error("GAGAL:", String(e?.message || e).slice(0, 300)); process.exit(1); });
