// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

/// @notice Subset antarmuka cheatcode Foundry yang dipakai suite ini —
///         dideklarasikan sendiri supaya tes tidak butuh dependensi luar (forge-std).
interface Vm {
    function prank(address msgSender) external;
    function warp(uint256 newTimestamp) external;
    function deal(address account, uint256 newBalance) external;
    function expectRevert() external;
    function expectRevert(bytes calldata revertData) external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData, address emitter) external;
    function etch(address target, bytes calldata newRuntimeBytecode) external;
}

/// @notice Basis tes ringan: konstanta Vm + assertion yang revert dengan pesan.
abstract contract TestLite {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function assertTrue(bool cond, string memory msg_) internal pure {
        if (!cond) revert(msg_);
    }

    function assertEq(uint256 a, uint256 b, string memory msg_) internal pure {
        if (a != b) revert(msg_);
    }

    function assertEq(address a, address b, string memory msg_) internal pure {
        if (a != b) revert(msg_);
    }

    function assertEq(bytes32 a, bytes32 b, string memory msg_) internal pure {
        if (a != b) revert(msg_);
    }
}
