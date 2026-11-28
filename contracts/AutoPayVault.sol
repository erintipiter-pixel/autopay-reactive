// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { MockERC20 } from "./MockERC20.sol";

/// @title AutoPayVault — brankas + eksekutor pembayaran AutoPay (rantai tujuan, Sepolia).
/// @notice Sumber kebenaran untuk uang (DESIGN.md §b/§d): user deposit token,
///         membuat rencana (penerima, jumlah persis, interval, cap allowance),
///         dan hanya callback dari Callback Proxy resmi — yang diinjeksi alamat
///         RSC AutoPayReactive — yang bisa mengeksekusi pembayaran, itupun hanya
///         bila: jumlah == rencana, now >= nextDue, periode itu belum dibayar,
///         allowance & saldo cukup, rencana aktif. Satu callback = maks satu
///         pembayaran per periode; callback bocor/duplikat tidak bisa menguras dana.
contract AutoPayVault is AbstractCallback {
    /// @notice Interval minimum rencana (detik) — anti-spam, sesuai DESIGN §b.
    uint256 public constant MIN_INTERVAL = 60;

    struct Plan {
        address payer;
        address payee;
        address token;
        uint256 amount; // jumlah persis per pembayaran
        uint256 interval; // detik antar pembayaran
        uint256 nextDue; // timestamp jatuh tempo berikutnya
        uint256 allowance; // sisa cap total yang diotorisasi payer
        bool active;
        uint256 paymentsMade;
    }

    uint256 public nextPlanId = 1;
    mapping(uint256 => Plan) public plans;
    /// @notice Anti double-pay: periode (ditandai timestamp nextDue-nya) sudah dibayar.
    mapping(uint256 => mapping(uint256 => bool)) public periodPaid;
    /// @notice Saldo deposit per payer per token.
    mapping(address => mapping(address => uint256)) public balances;
    /// @notice Dana terkunci oleh allowance rencana aktif (tidak bisa ditarik).
    mapping(address => mapping(address => uint256)) public locked;

    event PlanCreated(
        uint256 indexed planId,
        address payer,
        address payee,
        address token,
        uint256 amount,
        uint256 interval,
        uint256 nextDue
    );
    event PlanCancelled(uint256 indexed planId, address payer);
    event PaymentExecuted(uint256 indexed planId, address payee, uint256 amount, uint256 due);
    event Deposited(address indexed payer, address indexed token, uint256 amount);
    event Withdrawn(address indexed payer, address indexed token, uint256 amount);

    error PlanNotFound(uint256 planId);
    error NotPlanPayer(uint256 planId, address caller);
    error PlanNotActive(uint256 planId);
    error AmountMismatch(uint256 expected, uint256 got);
    error NotDueYet(uint256 planId, uint256 nextDue, uint256 nowTs);
    error PeriodAlreadyPaid(uint256 planId, uint256 due);
    error AllowanceExceeded(uint256 planId, uint256 remaining);
    error InsufficientBalance(address payer, address token);
    error IntervalTooSmall(uint256 interval);
    error ZeroAmount();
    error WithdrawExceedsFree(address token, uint256 free);

    constructor(address callbackProxy_, address callbackSender_)
        AbstractCallback(IPayable(payable(callbackProxy_)), callbackSender_)
    {}

    // ── Fungsi user ──────────────────────────────────────────────────────────

    /// @notice Deposit token ke brankas (payer harus approve dulu).
    function deposit(address token_, uint256 amount_) external {
        if (amount_ == 0) revert ZeroAmount();
        MockERC20(token_).transferFrom(msg.sender, address(this), amount_);
        balances[msg.sender][token_] += amount_;
        emit Deposited(msg.sender, token_, amount_);
    }

    /// @notice Tarik dana bebas (di luar allowance yang terkunci rencana aktif).
    function withdraw(address token_, uint256 amount_) external {
        uint256 free = balances[msg.sender][token_] - locked[msg.sender][token_];
        if (amount_ > free) revert WithdrawExceedsFree(token_, free);
        balances[msg.sender][token_] -= amount_;
        MockERC20(token_).transfer(msg.sender, amount_);
        emit Withdrawn(msg.sender, token_, amount_);
    }

    /// @notice Buat rencana pembayaran berulang. allowanceCap = total maksimum
    ///         yang boleh dibayarkan rencana ini selama hidupnya. Jatuh tempo
    ///         pertama = now + interval. Emit PlanCreated → RSC mendaftar sendiri.
    function createPlan(
        address payee_,
        address token_,
        uint256 amount_,
        uint256 interval_,
        uint256 allowanceCap_
    ) external returns (uint256 planId) {
        if (amount_ == 0) revert ZeroAmount();
        if (interval_ < MIN_INTERVAL) revert IntervalTooSmall(interval_);
        require(payee_ != address(0), "payee nol");
        require(token_ != address(0), "token nol");
        require(allowanceCap_ >= amount_, "cap < jumlah per pembayaran");
        uint256 free = balances[msg.sender][token_] - locked[msg.sender][token_];
        require(free >= amount_, "saldo bebas < pembayaran pertama");

        planId = nextPlanId++;
        uint256 due = block.timestamp + interval_;
        plans[planId] = Plan({
            payer: msg.sender,
            payee: payee_,
            token: token_,
            amount: amount_,
            interval: interval_,
            nextDue: due,
            allowance: allowanceCap_,
            active: true,
            paymentsMade: 0
        });
        locked[msg.sender][token_] += allowanceCap_;
        emit PlanCreated(planId, msg.sender, payee_, token_, amount_, interval_, due);
    }

    /// @notice Batalkan rencana (hanya payer pemilik). Sisa allowance dibuka kuncinya.
    function cancelPlan(uint256 planId_) external {
        Plan storage p = plans[planId_];
        if (p.payer == address(0)) revert PlanNotFound(planId_);
        if (p.payer != msg.sender) revert NotPlanPayer(planId_, msg.sender);
        if (!p.active) revert PlanNotActive(planId_);
        p.active = false;
        locked[p.payer][p.token] -= p.allowance;
        p.allowance = 0;
        emit PlanCancelled(planId_, msg.sender);
    }

    // ── Eksekusi pembayaran (callback) ───────────────────────────────────────

    /// @notice Eksekusi satu pembayaran. Argumen pertama (reactive_) diinjeksi
    ///         callback proxy dengan alamat RSC pengirim — pola autentikasi docs.
    ///         Semua penegakan jadwal/uang ada di sini, bukan di RSC.
    function executePayment(address reactive_, uint256 planId_, uint256 amount_)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive_)
    {
        Plan storage p = plans[planId_];
        if (p.payer == address(0)) revert PlanNotFound(planId_);
        if (!p.active) revert PlanNotActive(planId_);
        if (amount_ != p.amount) revert AmountMismatch(p.amount, amount_);
        uint256 due = p.nextDue;
        if (block.timestamp < due) revert NotDueYet(planId_, due, block.timestamp);
        if (periodPaid[planId_][due]) revert PeriodAlreadyPaid(planId_, due);
        if (p.allowance < amount_) revert AllowanceExceeded(planId_, p.allowance);
        if (balances[p.payer][p.token] < amount_) revert InsufficientBalance(p.payer, p.token);

        // Effects dulu, transfer terakhir.
        periodPaid[planId_][due] = true;
        p.nextDue = due + p.interval;
        p.allowance -= amount_;
        p.paymentsMade += 1;
        balances[p.payer][p.token] -= amount_;
        locked[p.payer][p.token] -= amount_;

        MockERC20(p.token).transfer(p.payee, amount_);
        emit PaymentExecuted(planId_, p.payee, amount_, due);
    }
}
