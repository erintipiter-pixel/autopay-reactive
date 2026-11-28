// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/// @title MockSystem — pengganti system contract Reactive untuk tes lokal.
/// @notice Kodenya di-etch ke alamat SYSTEM resmi (0x8888…8888) oleh tes, lalu
///         mencatat semua subscription + permintaan callback supaya tes bisa
///         memeriksa persis apa yang diminta AutoPayReactive, dan mengirimkan
///         callback-nya secara manual (mensimulasikan callback proxy).
contract MockSystem is ISystemContract {
    struct Recorded {
        uint256 chainId;
        address recipient;
        uint64 gasLimit;
        bytes payload;
    }

    Recorded[] public callbacks;
    uint256 public subscribeCount;
    uint256 public unsubscribeCount;
    uint256 public requestCallbackCount;
    bytes public lastRequestConfig;

    /// @notice Utang termock per kontrak (IPayable) — diatur tes via setDebt.
    mapping(address => uint256) public debts;

    receive() external payable {}

    function debt(address contract_) external view override returns (uint256) {
        return debts[contract_];
    }

    function setDebt(address contract_, uint256 amount_) external {
        debts[contract_] = amount_;
    }

    function requestCallback(CallbackVersion version_, bytes memory config_) external override {
        version_; // versi dicatat implisit; konfigurasi mentahnya disimpan apa adanya
        requestCallbackCount++;
        lastRequestConfig = config_;
    }

    function subscribe(uint256, address, uint256, uint256, uint256, uint256) external override {
        subscribeCount++;
    }

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external override {
        unsubscribeCount++;
    }

    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external override {
        callbacks.push(
            Recorded({
                chainId: config_.chainId,
                recipient: config_.recipient,
                gasLimit: config_.gasLimit,
                payload: config_.payload
            })
        );
    }

    function callbackCount() external view returns (uint256) {
        return callbacks.length;
    }

    function lastCallback() external view returns (uint256 chainId, address recipient, uint64 gasLimit, bytes memory payload) {
        Recorded storage r = callbacks[callbacks.length - 1];
        return (r.chainId, r.recipient, r.gasLimit, r.payload);
    }
}
