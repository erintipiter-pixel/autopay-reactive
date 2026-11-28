// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.29;

/// @title MockERC20 — token uji lokal ("tUSDC") untuk AutoPay.
/// @notice ERC20 minimal tulisan sendiri (tanpa dependensi luar) untuk tes lokal
///         dan demo testnet: mint terbuka (token uji), transfer/approve/transferFrom.
contract MockERC20 {
    string public name = "Mock USD";
    string public symbol = "tUSDC";
    uint8 public decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    function mint(address to_, uint256 amount_) external {
        totalSupply += amount_;
        balanceOf[to_] += amount_;
        emit Transfer(address(0), to_, amount_);
    }

    function approve(address spender_, uint256 amount_) external returns (bool) {
        allowance[msg.sender][spender_] = amount_;
        emit Approval(msg.sender, spender_, amount_);
        return true;
    }

    function transfer(address to_, uint256 amount_) external returns (bool) {
        _transfer(msg.sender, to_, amount_);
        return true;
    }

    function transferFrom(address from_, address to_, uint256 amount_) external returns (bool) {
        uint256 allowed = allowance[from_][msg.sender];
        require(allowed >= amount_, "ERC20: allowance kurang");
        if (allowed != type(uint256).max) {
            allowance[from_][msg.sender] = allowed - amount_;
        }
        _transfer(from_, to_, amount_);
        return true;
    }

    function _transfer(address from_, address to_, uint256 amount_) internal {
        require(to_ != address(0), "ERC20: penerima nol");
        require(balanceOf[from_] >= amount_, "ERC20: saldo kurang");
        balanceOf[from_] -= amount_;
        balanceOf[to_] += amount_;
        emit Transfer(from_, to_, amount_);
    }
}
