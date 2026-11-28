// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { IPayer } from "@reactive/src/interfaces/IPayer.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";

/// @title AutoPayReactive — mesin jadwal AutoPay (Reactive Lasna).
/// @notice Registry jadwal + pemicu (DESIGN.md §b/§c). Mendengar PlanCreated /
///         PlanCancelled dari AutoPayVault di Sepolia dan mendaftarkan jadwalnya
///         sendiri; pada denyut Event Cron, rencana yang jatuh tempo dipicu via
///         SYSTEM.requestCallbackV_1_0 ke vault. RSC TIDAK pernah memegang dana
///         user — hanya lREACT untuk gas + kredit eksekusi per-rencana.
///         Pendanaan = fitur inti: kredit per-rencana, jeda otomatis PAUSED_FUNDS
///         (bukan mati diam-diam), event TreasuryLow, refill terbuka fundPlan().
contract AutoPayReactive is AbstractReactive {
    // ── Konstanta protokol (BUILD-STATUS §1/§2) ─────────────────────────────
    uint256 public constant SEPOLIA_CHAIN_ID = 11155111;
    address public constant CRON_CONTRACT = 0x0000000000000000000000000000000000fffFfF;
    uint64 public constant CALLBACK_GAS_LIMIT = 1000000;

    bytes32 public constant PLAN_CREATED_TOPIC =
        keccak256("PlanCreated(uint256,address,address,address,uint256,uint256,uint256)");
    bytes32 public constant PLAN_CANCELLED_TOPIC = keccak256("PlanCancelled(uint256,address)");

    // ── Parameter pendanaan (kalibrasi awal; angka riil diukur Tahap 3) ─────
    /// @notice Debit kredit per eksekusi yang dipicu.
    uint256 public constant EXECUTION_DEBIT = 0.01 ether;
    /// @notice Kredit minimum agar rencana (yang jeda) aktif lagi (±20× debit).
    uint256 public constant MIN_EXECUTION_CREDIT = 0.2 ether;
    /// @notice Ambang saldo global RSC untuk event TreasuryLow.
    uint256 public constant TREASURY_LOW_THRESHOLD = 0.5 ether;
    /// @notice Maksimum pembayaran dipicu per denyut Cron (batas gas).
    uint256 public constant MAX_PER_TICK = 5;

    enum PlanState {
        UNKNOWN,
        ACTIVE,
        PAUSED_FUNDS,
        CANCELLED
    }

    struct Schedule {
        bool exists;
        uint256 amount;
        uint256 interval;
        uint256 nextDue; // cermin jadwal vault (vault tetap sumber kebenaran)
    }

    address public immutable owner;
    uint256 public immutable cronTopic0;

    /// @notice Vault tujuan (Sepolia). Dipasang via setVault setelah deploy —
    ///         pola urutan deploy docs: RSC → kontrak callback → setter.
    address public vault;

    mapping(uint256 => Schedule) public schedules;
    mapping(uint256 => PlanState) public planState;
    /// @notice Kredit eksekusi per-rencana (lREACT, terisolasi antar-rencana).
    mapping(uint256 => uint256) public executionCredit;
    uint256[] public planIds;
    uint256 public cursor;

    event VaultSet(address vault);
    event PlanRegistered(uint256 indexed planId, uint256 amount, uint256 interval, uint256 nextDue);
    event PlanRemoved(uint256 indexed planId);
    event PaymentTriggered(uint256 indexed planId, uint256 amount);
    event PlanFunded(uint256 indexed planId, address indexed funder, uint256 amount, uint256 credit);
    event Funded(address indexed funder, uint256 amount);
    event PlanPausedLowFunds(uint256 indexed planId, uint256 creditRemaining);
    event PlanResumed(uint256 indexed planId, uint256 credit);
    event TreasuryLow(uint256 balance);

    error NotOwner(address caller);
    error VaultNotSet();

    constructor(uint256 cronTopic0_) payable {
        owner = msg.sender;
        cronTopic0 = cronTopic0_;
        // Subscribe denyut Cron (origin = rantai ini, kontrak legacy Cron).
        SYSTEM.subscribe(block.chainid, CRON_CONTRACT, cronTopic0_, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }

    /// @notice Pasang alamat vault + subscribe PlanCreated/PlanCancelled darinya.
    function setVault(address vault_) external {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        vault = vault_;
        SYSTEM.subscribe(SEPOLIA_CHAIN_ID, vault_, uint256(PLAN_CREATED_TOPIC), REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(SEPOLIA_CHAIN_ID, vault_, uint256(PLAN_CANCELLED_TOPIC), REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit VaultSet(vault_);
    }

    // ── Pendanaan (terbuka) ──────────────────────────────────────────────────

    /// @notice Isi kredit eksekusi satu rencana — siapa pun boleh (termasuk payee).
    ///         Rencana PAUSED_FUNDS aktif lagi otomatis bila kredit ≥ ambang minimum.
    function fundPlan(uint256 planId_) external payable {
        executionCredit[planId_] += msg.value;
        emit PlanFunded(planId_, msg.sender, msg.value, executionCredit[planId_]);
        if (planState[planId_] == PlanState.PAUSED_FUNDS && executionCredit[planId_] >= MIN_EXECUTION_CREDIT) {
            planState[planId_] = PlanState.ACTIVE;
            emit PlanResumed(planId_, executionCredit[planId_]);
        }
    }

    /// @notice Isi saldo umum kontrak (operasional RSC di luar kredit per-rencana).
    function fund() external payable {
        emit Funded(msg.sender, msg.value);
    }

    receive() external payable override(AbstractPayer, IPayer) {}

    // ── react(): perutean log ────────────────────────────────────────────────

    /// @inheritdoc IReactive
    function react(LogRecord calldata log_) external override onlySystem {
        // Denyut Cron dari kontrak Cron resmi di rantai ini.
        if (log_.contractAddress == CRON_CONTRACT && log_.topic0 == cronTopic0 && log_.chainId == block.chainid) {
            _onCronTick();
            return;
        }
        // Event dari vault kita di Sepolia.
        if (vault != address(0) && log_.contractAddress == vault && log_.chainId == SEPOLIA_CHAIN_ID) {
            if (log_.topic0 == uint256(PLAN_CREATED_TOPIC)) {
                _onPlanCreated(log_);
            } else if (log_.topic0 == uint256(PLAN_CANCELLED_TOPIC)) {
                _onPlanCancelled(log_);
            }
            return;
        }
        // Origin/topic tak dikenal → abaikan (jangan revert; log asing bukan error).
    }

    function _onPlanCreated(LogRecord calldata log_) internal {
        uint256 planId = log_.topic1;
        if (schedules[planId].exists) return; // registrasi ganda → abaikan
        // data = abi.encode(payer, payee, token, amount, interval, nextDue)
        (, , , uint256 amount, uint256 interval, uint256 nextDue) =
            abi.decode(log_.data, (address, address, address, uint256, uint256, uint256));
        schedules[planId] = Schedule({exists: true, amount: amount, interval: interval, nextDue: nextDue});
        planState[planId] = PlanState.ACTIVE;
        planIds.push(planId);
        emit PlanRegistered(planId, amount, interval, nextDue);
    }

    function _onPlanCancelled(LogRecord calldata log_) internal {
        uint256 planId = log_.topic1;
        if (!schedules[planId].exists) return;
        schedules[planId].exists = false;
        planState[planId] = PlanState.CANCELLED;
        emit PlanRemoved(planId);
    }

    function _onCronTick() internal {
        // Pengawasan saldo global — mode kegagalan #1 ekosistem, dibuat terlihat.
        if (address(this).balance < TREASURY_LOW_THRESHOLD) {
            emit TreasuryLow(address(this).balance);
        }
        uint256 n = planIds.length;
        if (n == 0) return;

        uint256 scanned = 0;
        uint256 triggered = 0;
        uint256 i = cursor;
        while (scanned < n && triggered < MAX_PER_TICK) {
            uint256 planId = planIds[i % n];
            i++;
            scanned++;
            Schedule storage s = schedules[planId];
            if (!s.exists) continue;
            if (planState[planId] != PlanState.ACTIVE) continue;
            if (s.nextDue > block.timestamp) continue;

            // Jatuh tempo tapi kredit tak cukup → jeda otomatis + lapor, jangan mati diam-diam.
            if (executionCredit[planId] < EXECUTION_DEBIT) {
                planState[planId] = PlanState.PAUSED_FUNDS;
                emit PlanPausedLowFunds(planId, executionCredit[planId]);
                continue;
            }

            executionCredit[planId] -= EXECUTION_DEBIT;
            // Cermin jadwal maju satu interval (vault menegakkan ulang secara otoritatif).
            s.nextDue += s.interval;
            triggered++;

            // Argumen pertama sengaja address(0): callback proxy menimpanya
            // dengan alamat kontrak ini (mekanisme autentikasi AbstractCallback).
            bytes memory payload =
                abi.encodeWithSignature("executePayment(address,uint256,uint256)", address(0), planId, s.amount);
            SYSTEM.requestCallbackV_1_0(
                ISystemContract.CallbackConfiguration_V_1_0({
                    chainId: SEPOLIA_CHAIN_ID,
                    recipient: vault,
                    gasLimit: CALLBACK_GAS_LIMIT,
                    payload: payload
                })
            );
            emit PaymentTriggered(planId, s.amount);
        }
        cursor = i % n;
    }

    // ── Getter bantu ─────────────────────────────────────────────────────────

    function planCount() external view returns (uint256) {
        return planIds.length;
    }

    function isPaused(uint256 planId_) external view returns (bool) {
        return planState[planId_] == PlanState.PAUSED_FUNDS;
    }
}
