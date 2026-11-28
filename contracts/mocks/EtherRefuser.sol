// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * @notice TEST-ONLY mock (never deployed to any real network).
 * @dev A contract wallet that refuses plain Ether transfers: both receive()
 *      and fallback() revert, so EscrowManager.withdraw()'s low-level call
 *      fails and must revert with TransferFailed (restoring the ledger).
 *
 *      `depositGas()` is a named function (non-empty calldata) used only to
 *      give this contract enough Ether to pay gas while it is impersonated
 *      in tests; it does not weaken the refusal behaviour, because the
 *      escrow payout is a plain value transfer with empty calldata.
 */
contract EtherRefuser {
    /// @notice Test utility: fund this contract so it can pay gas.
    function depositGas() external payable {}

    receive() external payable {
        revert("EtherRefuser: plain transfers rejected");
    }

    fallback() external payable {
        revert("EtherRefuser: plain transfers rejected");
    }
}
