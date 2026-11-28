import fs from "node:fs";
const SEP = "https://ethereum-sepolia-rpc.publicnode.com";
const LAS = "https://lasna-rpc.rnk.dev/";
const TOK = "0xbE28725548f899F1e9322Be1DB8A8485014129ce";
const VAULT = "0xaA62b8B7ad8bE8c49262b4D33F0700aACFbe4D31";
const RSC = "0x97c7ff6ba1D8E00120b1fd03f93cdd4271Ab7d14";
const PAYEE = "0x36384443492a0c408edea15ce3f463f2b8989c03";
async function rpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }) });
  const j = await r.json();
  if (j.error) throw new Error(method + ": " + JSON.stringify(j.error).slice(0, 200));
  return j.result;
}
const pad = (a) => "000000000000000000000000" + a.slice(2).toLowerCase();
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
// selector helper (first 4 bytes of keccak — nilai standar dari ABI yang dikenal):
// balanceOf=70a08231, plans(uint256) perlu selector keccak "plans(uint256)" — hitung via eth_call gagal tanpa selector.
// Pakai selector yang dihitung dari artifact ABI lewat fungsi bawaan: tidak ada keccak di node murni.
// Alternatif: baca paymentsMade lewat log saja + saldo. plans() selector diambil dari deploy-result ABI di repo dengan ethers? ethers BOLEH untuk baca lokal (tanpa provider kirim).
import { ethers } from "ethers";
const vaultArt = JSON.parse(fs.readFileSync("/home/hatch/workspace/reactive/repo/out/AutoPayVault.sol/AutoPayVault.json", "utf8"));
const rscArt = JSON.parse(fs.readFileSync("/home/hatch/workspace/reactive/repo/out/AutoPayReactive.sol/AutoPayReactive.json", "utf8"));
const vIface = new ethers.Interface(vaultArt.abi);
const rIface = new ethers.Interface(rscArt.abi);
async function call(url, to, iface, fn, args) {
  const data = iface.encodeFunctionData(fn, args);
  const out = await rpc(url, "eth_call", [{ to, data }, "latest"]);
  return iface.decodeFunctionResult(fn, out);
}
const bal = await call(SEP, TOK, new ethers.Interface(["function balanceOf(address) view returns (uint256)"]), "balanceOf", [PAYEE]);
console.log("saldo tUSDC payee:", bal[0].toString());
const plan = await call(SEP, VAULT, vIface, "plans", [1]);
console.log("vault plans(1): payer", plan[0], "payee", plan[1], "amount", plan[3].toString(), "interval", plan[4].toString(), "nextDue", plan[5].toString(), "allowanceSisa", plan[6].toString(), "active", plan[7], "paymentsMade", plan[8].toString());
const credit = await call(LAS, RSC, rIface, "executionCredit", [1]);
const state = await call(LAS, RSC, rIface, "planState", [1]);
console.log("RSC executionCredit(1):", credit[0].toString(), "| planState(1):", state[0].toString(), "(1=ACTIVE)");
// Log PaymentExecuted: rentang sempit 1500 blok
const latest = Number(BigInt(await rpc(SEP, "eth_blockNumber", [])));
const logs = await rpc(SEP, "eth_getLogs", [{ address: VAULT, fromBlock: "0x" + Math.max(0, latest - 1500).toString(16), toBlock: "latest" }]);
const payeeWord = pad(PAYEE);
const amountWord = word(25000000n);
const hits = logs.filter((l) => l.data.length === 2 + 64 * 3 && l.data.toLowerCase().includes(payeeWord) && l.data.toLowerCase().includes(amountWord));
console.log("PaymentExecuted logs:", JSON.stringify(hits.map((l) => ({ tx: l.transactionHash, block: Number(BigInt(l.blockNumber)), topic0: l.topics[0] })), null, 1));
fs.writeFileSync("/tmp/verify-autopay.json", JSON.stringify({ payeeBalance: bal[0].toString(), paymentsMade: plan[8].toString(), allowanceSisa: plan[6].toString(), nextDue: plan[5].toString(), credit: credit[0].toString(), planState: state[0].toString(), logs: hits.map((l) => ({ tx: l.transactionHash, block: Number(BigInt(l.blockNumber)), topic0: l.topics[0] })) }, null, 2));
console.log("tersimpan /tmp/verify-autopay.json");
