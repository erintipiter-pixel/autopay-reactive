// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

import { TestLite } from "./helpers/TestLite.sol";
import { MockSystem } from "./mocks/MockSystem.sol";
import { MockERC20 } from "../contracts/MockERC20.sol";
import { AutoPayVault } from "../contracts/AutoPayVault.sol";
import { AutoPayReactive } from "../contracts/AutoPayReactive.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";

/// @title Suite tes lokal AutoPay (Tahap 2): vault + RSC + alur ujung-ke-ujung
///        dengan system contract termock (etch di alamat SYSTEM resmi) dan
///        pengiriman callback tersimulasi (prank sebagai proxy resmi Sepolia,
///        argumen pertama payload ditimpa alamat RSC — persis perilaku proxy asli).
contract AutoPaySystemTest is TestLite {
    address internal constant SYSTEM_ADDR = 0x8888888888888888888888888888888888888888;
    address internal constant PROXY = 0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4; // Callback Proxy Sepolia (BUILD-STATUS §2)
    address internal constant CRON_ADDR = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON100_TOPIC = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;
    uint256 internal constant SEPOLIA = 11155111;
    uint256 internal constant T0 = 1000000;
    uint256 internal constant AMOUNT = 10 * 1e6; // 10 tUSDC
    uint256 internal constant INTERVAL = 60;

    address internal payer = address(0xA11CE);
    address internal payee = address(0xB0B);
    address internal stranger = address(0xDEAD);

    MockERC20 internal token;
    AutoPayVault internal vault;
    AutoPayReactive internal reactive;
    MockSystem internal sys; // diakses via SYSTEM_ADDR (etch)

    function setUp() public {
        vm.warp(T0);
        token = new MockERC20();

        MockSystem mock = new MockSystem();
        vm.etch(SYSTEM_ADDR, address(mock).code);
        sys = MockSystem(payable(SYSTEM_ADDR));

        reactive = new AutoPayReactive(CRON100_TOPIC);
        vault = new AutoPayVault(PROXY, address(reactive));
        reactive.setVault(address(vault));

        token.mint(payer, 1000 * 1e6);
        vm.prank(payer);
        token.approve(address(vault), type(uint256).max);
        vm.prank(payer);
        vault.deposit(address(token), 500 * 1e6);

        vm.deal(payer, 10 ether);
        vm.deal(address(this), 10 ether);
    }

    // ── Helper ───────────────────────────────────────────────────────────────

    function _createPlan(uint256 cap_) internal returns (uint256 planId) {
        vm.prank(payer);
        planId = vault.createPlan(payee, address(token), AMOUNT, INTERVAL, cap_);
    }

    function _registerOnRSC(uint256 planId_) internal {
        (
            address payer_,
            address payee_,
            address token_,
            uint256 amount_,
            uint256 interval_,
            uint256 nextDue_,
            ,
            ,

        ) = vault.plans(planId_);
        IReactive.LogRecord memory log_;
        log_.chainId = SEPOLIA;
        log_.contractAddress = address(vault);
        log_.topic0 = uint256(reactive.PLAN_CREATED_TOPIC());
        log_.topic1 = planId_;
        log_.data = abi.encode(payer_, payee_, token_, amount_, interval_, nextDue_);
        vm.prank(SYSTEM_ADDR);
        reactive.react(log_);
    }

    function _cronTick() internal {
        IReactive.LogRecord memory log_;
        log_.chainId = block.chainid;
        log_.contractAddress = CRON_ADDR;
        log_.topic0 = CRON100_TOPIC;
        vm.prank(SYSTEM_ADDR);
        reactive.react(log_);
    }

    /// @notice Kirim callback terakhir yang tercatat, mensimulasikan proxy:
    ///         pemanggil = proxy resmi, argumen pertama = alamat RSC.
    function _deliverCallback(uint256 planId_, uint256 amount_) internal {
        vm.prank(PROXY);
        vault.executePayment(address(reactive), planId_, amount_);
    }

    function _fundPlan(uint256 planId_, uint256 value_) internal {
        vm.prank(payer);
        reactive.fundPlan{value: value_}(planId_);
    }

    // ── Tes vault: pembuatan rencana & kunci dana ────────────────────────────

    function test_CreatePlan_RegistersAndLocks() public {
        uint256 planId = _createPlan(100 * 1e6);
        assertEq(planId, 1, "planId pertama harus 1");
        (address payer_, address payee_, , uint256 amount_, uint256 interval_, uint256 nextDue_, uint256 allowance_, bool active_,) =
            vault.plans(planId);
        assertEq(payer_, payer, "payer salah");
        assertEq(payee_, payee, "payee salah");
        assertEq(amount_, AMOUNT, "amount salah");
        assertEq(interval_, INTERVAL, "interval salah");
        assertEq(nextDue_, T0 + INTERVAL, "nextDue harus now+interval");
        assertEq(allowance_, 100 * 1e6, "allowance salah");
        assertTrue(active_, "rencana harus aktif");
        assertEq(vault.locked(payer, address(token)), 100 * 1e6, "locked harus = cap");

        _registerOnRSC(planId);
        (bool exists, uint256 rAmount, uint256 rInterval, uint256 rDue) = reactive.schedules(planId);
        assertTrue(exists, "RSC: rencana harus terdaftar");
        assertEq(rAmount, AMOUNT, "RSC: amount salah");
        assertEq(rInterval, INTERVAL, "RSC: interval salah");
        assertEq(rDue, T0 + INTERVAL, "RSC: nextDue salah");
        assertEq(uint256(reactive.planState(planId)), uint256(AutoPayReactive.PlanState.ACTIVE), "RSC: state harus ACTIVE");
        assertEq(sys.subscribeCount(), 3, "subscription: 1 Cron + PlanCreated + PlanCancelled");
    }

    function test_CreatePlan_IntervalTooSmall_Reverts() public {
        vm.prank(payer);
        vm.expectRevert();
        vault.createPlan(payee, address(token), AMOUNT, 30, 100 * 1e6);
    }

    function test_Withdraw_RespectsLockedAllowance() public {
        _createPlan(100 * 1e6); // deposit 500, terkunci 100 → bebas 400
        vm.prank(payer);
        vm.expectRevert();
        vault.withdraw(address(token), 400 * 1e6 + 1);
        vm.prank(payer);
        vault.withdraw(address(token), 400 * 1e6);
        assertEq(token.balanceOf(payer), 500 * 1e6 + 400 * 1e6, "saldo payer setelah withdraw salah");
    }

    // ── Tes vault: penegakan executePayment ──────────────────────────────────

    function test_ExecutePayment_BeforeDue_Reverts() public {
        uint256 planId = _createPlan(100 * 1e6);
        vm.prank(PROXY);
        vm.expectRevert();
        vault.executePayment(address(reactive), planId, AMOUNT);
    }

    function test_ExecutePayment_WrongAmount_Reverts() public {
        uint256 planId = _createPlan(100 * 1e6);
        vm.warp(T0 + INTERVAL);
        vm.prank(PROXY);
        vm.expectRevert();
        vault.executePayment(address(reactive), planId, AMOUNT + 1);
    }

    function test_ExecutePayment_FromStranger_Reverts() public {
        uint256 planId = _createPlan(100 * 1e6);
        vm.warp(T0 + INTERVAL);
        vm.prank(stranger);
        vm.expectRevert();
        vault.executePayment(address(reactive), planId, AMOUNT);
    }

    function test_ExecutePayment_WrongReactiveSender_Reverts() public {
        uint256 planId = _createPlan(100 * 1e6);
        vm.warp(T0 + INTERVAL);
        bytes memory expected = abi.encodeWithSelector(
            AbstractCallback.CallbackNotAuthorized.selector, stranger, address(reactive)
        );
        vm.prank(PROXY);
        vm.expectRevert(expected);
        vault.executePayment(stranger, planId, AMOUNT);
    }

    function test_ExecutePayment_AllowanceExhausted_Reverts() public {
        uint256 planId = _createPlan(AMOUNT); // cap = tepat 1 pembayaran
        _registerOnRSC(planId);
        _fundPlan(planId, 1 ether);
        vm.warp(T0 + INTERVAL);
        _cronTick();
        _deliverCallback(planId, AMOUNT);
        assertEq(token.balanceOf(payee), AMOUNT, "pembayaran pertama harus masuk");

        // Periode berikutnya: RSC tetap memicu (cermin jadwalnya maju),
        // vault menolak karena allowance habis — penegakan dua lapis.
        vm.warp(T0 + 2 * INTERVAL);
        _cronTick();
        assertEq(sys.callbackCount(), 2, "RSC harus memicu callback kedua");
        vm.prank(PROXY);
        vm.expectRevert();
        vault.executePayment(address(reactive), planId, AMOUNT);
    }

    function test_CancelPlan_BlocksFurtherPayments() public {
        uint256 planId = _createPlan(100 * 1e6);
        vm.prank(payer);
        vault.cancelPlan(planId);
        assertEq(vault.locked(payer, address(token)), 0, "locked harus lepas setelah cancel");
        vm.warp(T0 + INTERVAL);
        vm.prank(PROXY);
        vm.expectRevert();
        vault.executePayment(address(reactive), planId, AMOUNT);
    }

    // ── Tes ujung-ke-ujung: Cron → react → callback → bayar tepat sekali ────

    function test_EndToEnd_CronTick_PaysExactlyOnce() public {
        uint256 planId = _createPlan(100 * 1e6);
        _registerOnRSC(planId);
        _fundPlan(planId, 1 ether);

        // Belum jatuh tempo: tick tidak memicu apa-apa.
        _cronTick();
        assertEq(sys.callbackCount(), 0, "belum due: tidak boleh ada callback");

        vm.warp(T0 + INTERVAL);
        _cronTick();
        assertEq(sys.callbackCount(), 1, "due: tepat 1 callback diminta");
        (uint256 cbChain, address cbRecipient, , bytes memory cbPayload) = sys.lastCallback();
        assertEq(cbChain, SEPOLIA, "callback harus ke Sepolia");
        assertEq(cbRecipient, address(vault), "recipient callback harus vault");
        bytes memory expectedPayload =
            abi.encodeWithSignature("executePayment(address,uint256,uint256)", address(0), planId, AMOUNT);
        assertEq(keccak256(cbPayload), keccak256(expectedPayload), "payload callback salah");
        assertEq(reactive.executionCredit(planId), 1 ether - 0.01 ether, "kredit harus terdebit 1x");

        // Tick kedua di waktu yang sama: cermin jadwal sudah maju → tidak memicu lagi.
        _cronTick();
        assertEq(sys.callbackCount(), 1, "tick ulang tidak boleh memicu callback kedua");

        _deliverCallback(planId, AMOUNT);
        assertEq(token.balanceOf(payee), AMOUNT, "payee harus menerima tepat 1 pembayaran");
        (, , , , , uint256 nextDue2, uint256 allowance2, , uint256 made) = vault.plans(planId);
        assertEq(nextDue2, T0 + 2 * INTERVAL, "vault nextDue harus maju 1 interval");
        assertEq(allowance2, 100 * 1e6 - AMOUNT, "allowance harus berkurang 1 pembayaran");
        assertEq(made, 1, "paymentsMade harus 1");

        // Callback yang sama dikirim ulang (duplikat/bocor) → ditolak vault.
        vm.prank(PROXY);
        vm.expectRevert();
        vault.executePayment(address(reactive), planId, AMOUNT);
        assertEq(token.balanceOf(payee), AMOUNT, "duplikat tidak boleh membayar lagi");
    }

    // ── Tes RSC: autentikasi & perutean react() ──────────────────────────────

    function test_React_FromNonSystem_Reverts() public {
        IReactive.LogRecord memory log_;
        log_.chainId = block.chainid;
        log_.contractAddress = CRON_ADDR;
        log_.topic0 = CRON100_TOPIC;
        bytes memory expected = abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), SYSTEM_ADDR);
        vm.expectRevert(expected);
        reactive.react(log_);
    }

    function test_React_UnknownOrigin_Ignored() public {
        IReactive.LogRecord memory log_;
        log_.chainId = block.chainid;
        log_.contractAddress = stranger; // kontrak tak dikenal membawa topic Cron
        log_.topic0 = CRON100_TOPIC;
        vm.prank(SYSTEM_ADDR);
        reactive.react(log_); // tidak revert, tidak bertindak
        assertEq(sys.callbackCount(), 0, "origin asing tidak boleh memicu callback");
    }

    // ── Tes pendanaan: jeda otomatis + TreasuryLow + refill ─────────────────

    function test_LowCredit_PausesWithEvents() public {
        uint256 planId = _createPlan(100 * 1e6);
        _registerOnRSC(planId);
        _fundPlan(planId, 0.005 ether); // < EXECUTION_DEBIT (0.01) dan saldo global < ambang TreasuryLow

        vm.warp(T0 + INTERVAL);
        vm.expectEmit(true, true, false, true, address(reactive));
        emit AutoPayReactive.TreasuryLow(0.005 ether);
        vm.expectEmit(true, false, false, true, address(reactive));
        emit AutoPayReactive.PlanPausedLowFunds(planId, 0.005 ether);
        _cronTick();

        assertEq(uint256(reactive.planState(planId)), uint256(AutoPayReactive.PlanState.PAUSED_FUNDS), "state harus PAUSED_FUNDS");
        assertTrue(reactive.isPaused(planId), "isPaused harus true");
        assertEq(sys.callbackCount(), 0, "rencana jeda tidak boleh memicu callback");
    }

    function test_Refill_ResumesAndPays() public {
        uint256 planId = _createPlan(100 * 1e6);
        _registerOnRSC(planId);
        _fundPlan(planId, 0.005 ether);
        vm.warp(T0 + INTERVAL);
        _cronTick();
        assertTrue(reactive.isPaused(planId), "rencana harus jeda dulu");

        _fundPlan(planId, 1 ether); // refill ≥ MIN_EXECUTION_CREDIT → aktif lagi
        assertEq(uint256(reactive.planState(planId)), uint256(AutoPayReactive.PlanState.ACTIVE), "setelah refill state harus ACTIVE");

        _cronTick();
        assertEq(sys.callbackCount(), 1, "setelah refill tick harus memicu callback");
        _deliverCallback(planId, AMOUNT);
        assertEq(token.balanceOf(payee), AMOUNT, "setelah refill pembayaran harus jalan lagi");
    }

    function test_PlanCancelled_RemovesFromRegistry() public {
        uint256 planId = _createPlan(100 * 1e6);
        _registerOnRSC(planId);
        _fundPlan(planId, 1 ether);

        vm.prank(payer);
        vault.cancelPlan(planId);
        IReactive.LogRecord memory log_;
        log_.chainId = SEPOLIA;
        log_.contractAddress = address(vault);
        log_.topic0 = uint256(reactive.PLAN_CANCELLED_TOPIC());
        log_.topic1 = planId;
        vm.prank(SYSTEM_ADDR);
        reactive.react(log_);

        assertEq(uint256(reactive.planState(planId)), uint256(AutoPayReactive.PlanState.CANCELLED), "state harus CANCELLED");
        (bool exists, , , ) = reactive.schedules(planId);
        assertTrue(!exists, "registry harus bersih setelah cancel");

        vm.warp(T0 + INTERVAL);
        _cronTick();
        assertEq(sys.callbackCount(), 0, "rencana batal tidak boleh memicu callback");
    }
}
