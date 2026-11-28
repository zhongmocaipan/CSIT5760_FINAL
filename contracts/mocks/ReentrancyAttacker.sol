// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IEscrowManager {
    function withdraw() external;
}

/**
 * @notice TEST-ONLY mock (never deployed to any real network).
 * @dev Malicious "seller wallet" used to validate the reentrancy protection
 *      of EscrowManager.withdraw(). When it receives Ether from the escrow
 *      contract, its receive() hook tries to re-enter withdraw(). The attempt
 *      is wrapped in try/catch so the test can observe the outcome:
 *      `reentryBlocked` must be true and `reentrySucceeded` must be false.
 */
contract ReentrancyAttacker {
    IEscrowManager public immutable target;
    bool public attackStarted;
    bool public reentryAttempted;
    bool public reentryBlocked;
    bool public reentrySucceeded;
    uint256 public reentryDepth;

    constructor(address target_) {
        target = IEscrowManager(target_);
    }

    /// @notice Triggers the first (legitimate) withdrawal.
    function startAttack() external {
        attackStarted = true;
        target.withdraw();
    }

    receive() external payable {
        if (msg.sender == address(target) && !reentryAttempted) {
            reentryAttempted = true;
            reentryDepth += 1;
            try target.withdraw() {
                reentrySucceeded = true;
            } catch {
                reentryBlocked = true;
            }
        }
    }
}
