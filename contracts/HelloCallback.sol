// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

/// @title HelloCallback — kontrak tujuan spike di Sepolia (Tahap 1 AutoPay Reactive).
/// @notice Callback no-op: hanya menghitung + meng-emit event sebagai bukti penerimaan.
///         Autentikasi dua lapis persis pola docs: onlyServiceProvider (pemanggil =
///         callback proxy resmi Sepolia) + onlyCallbackSender (alamat yang diinjeksi
///         proxy = HelloReactive yang diotorisasi).
contract HelloCallback is AbstractCallback {
    event Ponged(address indexed reactive_, uint256 value_);

    uint256 public pongCount;
    uint256 public lastValue;

    constructor(IPayable callbackProxy_, address callbackSender_)
        payable
        AbstractCallback(callbackProxy_, callbackSender_)
    {}

    function pong(address reactive_, uint256 value_)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive_)
    {
        pongCount += 1;
        lastValue = value_;
        emit Ponged(reactive_, value_);
    }

    /// @notice Settle utang callback dari saldo kontrak sendiri (pola docs).
    function coverDebt() external {
        _coverDebt();
    }
}
