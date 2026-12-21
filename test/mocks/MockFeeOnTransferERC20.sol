// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice ERC20 that burns `amount * feeBps / 10_000` on every transfer/transferFrom.
contract MockFeeOnTransferERC20 is ERC20 {
    uint256 public constant BPS_DENOMINATOR = 10_000;

    uint256 public feeBps;

    constructor(string memory name_, string memory symbol_, uint256 feeBps_) ERC20(name_, symbol_) {
        _setFeeBps(feeBps_);
    }

    function setFeeBps(uint256 newFeeBps) external {
        _setFeeBps(newFeeBps);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external {
        _burn(from, amount);
    }

    /// @notice Burns tokens from an arbitrary account for negative balance-delta tests.
    function slash(address account, uint256 amount) external {
        _burn(account, amount);
    }

    /// @notice Forces an account balance to an exact value (mint or burn difference).
    function forceSetBalance(address account, uint256 newBalance) external {
        uint256 current = balanceOf(account);
        if (newBalance > current) {
            _mint(account, newBalance - current);
        } else if (newBalance < current) {
            _burn(account, current - newBalance);
        }
    }

    function _setFeeBps(uint256 newFeeBps) private {
        require(newFeeBps <= BPS_DENOMINATOR, "MockFeeOnTransferERC20: fee too high");
        feeBps = newFeeBps;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0) || feeBps == 0) {
            super._update(from, to, value);
            return;
        }

        uint256 fee = Math.mulDiv(value, feeBps, BPS_DENOMINATOR);
        if (fee > 0) {
            super._update(from, address(0), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}
