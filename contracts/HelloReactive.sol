// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";

/// @title HelloReactive — spike RSC di Lasna (Tahap 1 AutoPay Reactive).
/// @notice Subscribe ke event Ping dari PingEmitter di Sepolia; tiap event cocok,
///         minta callback no-op `pong(address,uint256)` ke HelloCallback di Sepolia
///         lewat SYSTEM.requestCallbackV_1_0 (pola Omni terkini — BUKAN emit Callback legacy).
contract HelloReactive is AbstractReactive {
    uint256 private constant SEPOLIA_CHAIN_ID = 11155111;
    uint64 private constant CALLBACK_GAS_LIMIT = 1000000;

    address private immutable _owner;
    uint256 private immutable _topic0;

    address private _recipient;

    event RecipientSet(address recipient);
    event CallbackRequested(uint256 value);

    constructor(address emitter_, uint256 topic0_) payable {
        _owner = msg.sender;
        _topic0 = topic0_;

        SYSTEM.subscribe(
            SEPOLIA_CHAIN_ID,
            emitter_,
            topic0_,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
    }

    /// @notice Urutan deploy per docs Callback Contracts: RSC dulu, kontrak callback
    ///         menyusul, recipient dipasang lewat setter owner-only ini.
    function setRecipient(address recipient_) external {
        require(msg.sender == _owner, "not owner");
        _recipient = recipient_;
        emit RecipientSet(recipient_);
    }

    function recipient() external view returns (address) {
        return _recipient;
    }

    /// @inheritdoc IReactive
    function react(LogRecord calldata log_) external override onlySystem {
        if (log_.topic0 != _topic0) {
            return;
        }
        address target = _recipient;
        if (target == address(0)) {
            return;
        }
        // Ping(address indexed sender, uint256 value): value non-indexed → ada di data.
        uint256 value = abi.decode(log_.data, (uint256));

        // Argumen pertama sengaja address(0): callback proxy menimpanya dengan
        // alamat kontrak reactive ini (mekanisme autentikasi AbstractCallback).
        bytes memory payload = abi.encodeWithSignature("pong(address,uint256)", address(0), value);

        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: SEPOLIA_CHAIN_ID,
                recipient: target,
                gasLimit: CALLBACK_GAS_LIMIT,
                payload: payload
            })
        );

        emit CallbackRequested(value);
    }
}
