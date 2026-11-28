// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

/// @title PingEmitter — kontrak pemancar event sederhana di rantai origin (Sepolia).
/// @notice Bagian dari spike Tahap 1 AutoPay Reactive: sumber event paling sederhana
///         untuk membuktikan alur subscribe → react() → callback ujung-ke-ujung.
contract PingEmitter {
    event Ping(address indexed sender, uint256 value);

    function ping(uint256 value) external {
        emit Ping(msg.sender, value);
    }
}
