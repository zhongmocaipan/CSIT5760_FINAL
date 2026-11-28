# TrustGuard (EscrowManager) — Security Audit Report

**Course:** CSIT5760 Blockchain and Smart Contracts · AY 2026–2027
**Student:** LIU Fangyi (21316397)
**Audit date:** November 2026
**Contract under audit:** `contracts/EscrowManager.sol` (Solidity 0.8.28, optimizer 200 runs, evmVersion cancun)
**Supporting artifacts:** `contracts/mocks/ReentrancyAttacker.sol`, `contracts/mocks/EtherRefuser.sol` (test-only harnesses, never deployed), `test/EscrowManager.test.js` (78 tests, all passing), `coverage` (100% stmts/branch/funcs/lines on EscrowManager.sol)

---

## 1. Scope

| In scope | Out of scope |
|---|---|
| `EscrowManager.sol` — all external/public functions, modifiers, events, custom errors, ledger accounting, state machine | Mock contracts (test harnesses only) |
| Interaction patterns: role calls, timeout claims, arbitration, withdrawal | Hardhat scripts (no security surface on-chain) |
| Tool-based static analysis (Slither) | Third-party OpenZeppelin Contracts 5.6.1 internals (assumed audited upstream; only the inherited surface is reviewed) |

## 2. Methodology

1. **Static analysis** with Slither (`slither-analyzer`, Python) against the native solc 0.8.28 executable. Raw output: `audit/slither-output.txt`.
2. **Targeted attack simulation** on a local Hardhat network:
   - live reentrancy attacker (mock contract with re-entering `receive()`),
   - failing-recipient wallet (mock contract rejecting all plain ETH transfers),
   - full negative/guard matrix (wrong role, wrong state, non-existent id, paused).
3. **Manual line-by-line review** against the guidelines' Section 8.1 checklist (Section 4 below).
4. **Invariant testing:** the conservation invariant
   `balance(contract) == Σ pendingWithdrawals + Σ price(Funded|Shipped|Disputed deals)`
   is asserted after every value-moving step across the suite.
5. **Remediation & retest:** every finding is either fixed and retested (full suite + coverage) or explicitly dispositioned with rationale.

## 3. Findings register

Severity scale (guidelines §8): Critical / High / Medium / Low / Informational.

| ID | Title | Severity | Location | Status |
|---|---|---|---|---|
| F-01 | Trusted arbitrator can misaward disputed deals | Informational (accepted design assumption) | `resolveDispute` | Documented; not remediable without governance module (see §5) |
| F-02 | Owner can pause withdrawals indefinitely | Low (accepted design assumption) | `withdraw` guarded by `whenNotPaused` | Documented trade-off: containment > convenience during incidents |
| F-03 | `markShipped` is a declaration, not proof of delivery | Informational | `markShipped` | By design; real evidence off-chain, optionally hashed in `descHash` |
| F-04 | Fee floor rounding favours the seller | Informational | `_releaseToSeller` | Intentional, bounded (less than 1 wei per deal), documented |
| F-05 … F-12 | Slither detector output (8 detectors fired; all Informational/Low, none in EscrowManager's own accounting logic) | Informational / Low | see §3.1 | All dispositioned §3.1 — no code change required |

### 3.1 Slither analysis

**Run:** 2026-11-28 · slither-analyzer **0.11.6** · solc **0.8.28+commit.7893614a** · command
`slither contracts/EscrowManager.sol --solc <solc-0.8.28> --fail-none --solc-remaps "@openzeppelin/=node_modules/@openzeppelin/"` ·
7 contracts analyzed with 102 detectors · **21 results, exit code 0**. Raw unedited output:
`slither-output.txt` (this folder). No Critical/High/Medium detector fired.

Per-detector interpretation and disposition:

| # | Detector | Location | Interpretation | Disposition |
|---|---|---|---|---|
| F-05 | `missing-zero-check` | OZ `Ownable2Step.transferOwnership` (node_modules) | Slither flags that `pendingOwner` can be set to `address(0)` without a zero-check. In OZ 5.x this is **intentional**: setting pending owner to zero is the documented way to *cancel* a pending transfer, and `acceptOwnership` can never be called by the zero address. Acceptance requires the pending owner to be the caller. | Not applicable — upstream audited design. No change. |
| F-06 | `timestamp` (4 comparisons) | `markShipped` L272, `raiseDispute` L308, `cancelAfterShippingWindow` L326, `releaseAfterDisputeWindow` L347 | The contract compares `block.timestamp` against deadlines. This is **inherent to a time-windowed escrow** — the feature *is* time-based. Windows are day-scale (3d/2d); a transaction near the cutoff can be included after it, so the relevant evidence is the inclusion block timestamp. Both sides of every boundary (deadline, deadline+1) are tested exactly. | Accepted by design; risk assessed negligible. Tests: TC-04/05/07 boundary group. |
| F-07 | `assembly` (9 functions) | OZ `StorageSlot.get*Slot` (node_modules) | Inline assembly used by OpenZeppelin's ERC-7201 namespaced-storage helpers, consumed internally by `Pausable`/`ReentrancyGuard`. Audited upstream; our contract contains **zero assembly**. | Not applicable — third-party audited code. |
| F-08 | `pragma` | `EscrowManager.sol` (0.8.28) vs OZ files (^0.8.20) | Mixed pragma constraints are normal when inheriting libraries published with floating constraints. Compilation is pinned to **exactly 0.8.28** for every file (Hardhat config), so the deployed bytecode is unambiguous — the same pin is reused for Etherscan verification. | Informational; no change. |
| F-09 | `dead-code` (2 functions) | OZ `Context._msgData`, `Context._contextSuffixLength` (node_modules) | Unused inherited helpers from OpenZeppelin's `Context`. Removed automatically from deployed bytecode by the compiler. | Not applicable — upstream artifact. |
| F-10 | `solc-version` | OZ files' ^0.8.20 constraint | Slither warns the *constraint range* admits compilers with known bugs (VerbatimInvalidDeduplication etc.). Those bugs affect older compilers; the **resolved compiler is 0.8.28**, in which all listed bugs are long fixed. | Not applicable — compiled with 0.8.28; verified in build info and on Etherscan. |
| F-11 | `low-level-calls` | `withdraw` L394: `msg.sender.call{value: amount}("")` | Deliberate design: `send`/`transfer` cap forwarded gas at 2300 and break payouts to contract wallets. The call's success is **checked** (`if (!ok) revert TransferFailed()`), the ledger is zeroed *before* the call (CEI), the function is `nonReentrant` and pausable, and a failing payout reverts atomically (ledger restored — proven with the `EtherRefuser` mock). | Accepted by design; contained. Tests: TC-13 (reentrancy attacker), TC-14 (failing payout). |
| F-12 | `unindexed-event-address` | OZ `Pausable.Paused/Unpaused` events | Event parameter is not `indexed` — a filtering convenience issue in OZ's upstream event signature, not a security property. Changing it would fork OZ code for no security benefit. | Not applicable — upstream signature. |

**Summary:** every fired detector is either (a) inside audited OpenZeppelin code we do not
modify, or (b) an inherent, documented, and test-validated property of the escrow design
(timestamp windows, low-level payout call). **No finding required a code change**, and no
detector flagged the contract's accounting, access control, or state-machine logic.



### 3.2 Attack-simulation results (executed, not hypothetical)

| Attack | Harness | Result |
|---|---|---|
| Reentrancy via `withdraw` | `ReentrancyAttacker` as seller, re-enters from `receive()` | Inner call blocked (`reentryBlocked=true`, `reentrySucceeded=false`); ledger paid exactly once; contract retains only the fee. **Contained.** |
| Payout to Ether-refusing contract | `EtherRefuser` as creditor | `withdraw` reverts `TransferFailed`; ledger **restored** to full amount (atomicity); funds neither lost nor stuck. **Contained.** |
| Double withdrawal | same seller twice | second call reverts `NothingToWithdraw`. **Contained.** |
| Arbitration replay | resolve twice | second call reverts `WrongState(Completed/Refunded)` — terminal states irreversible. **Contained.** |
| Self-arbitration | buyer/seller/owner/stranger call `resolveDispute` | all revert `NotArbitrator`. **Contained.** |
| Privilege escalation | non-owner `addArbitrator`/`pause`/`removeArbitrator`/`unpause` | revert `OwnableUnauthorizedAccount(caller)`. **Contained.** |
| Deadline manipulation | boundary-exact timestamps (`setNextBlockTimestamp`) | window guards behave per spec at deadline and deadline+1 on both `markShipped`/`raiseDispute` (strict `>` reverts) and timeout claims (`<=` reverts). **Correct.** |
| Overpayment / underpayment | `fund` with `price±1 wei` | revert `ValueMismatch(expected, provided)`; balances unchanged. **Contained.** |

## 4. Manual review (guidelines §8.1 checklist)

| Item | Review result | Validated by |
|---|---|---|
| Checks–effects–interactions | Every credit path is a pure state update (`pendingWithdrawals[x] += …`) with no external call; the only external call in the contract is the `withdraw` payout, placed after the ledger zeroing. `_releaseToSeller` never transfers. | TC-13/14; Slither reentrancy detectors; code review |
| Reentrancy protection | `nonReentrant` on `withdraw` as defence-in-depth over CEI. Lifecycle functions need no guard because they never call out. | Live attacker test (78-test suite) |
| Access control | Guard order everywhere: `whenNotPaused` → `dealExists` → role (`onlyBuyerOf`/`onlySellerOf`/arbitrator check/`onlyOwner`) → `inState`. No `tx.origin` anywhere; `msg.sender` only. Ownership via OZ `Ownable2Step` (handover requires acceptance). | Full negative matrix incl. guard-matrix describe |
| Input validation | `ZeroAddress`/`ZeroPrice` on creation; exact-value deposits (`ValueMismatch`); constructor bounds (`InvalidWindow` requires both windows > 0, `InvalidFee` requires fee ≤ 500 bps); `dealId == 0 || dealId >= nextDealId` → `NonExistentDeal` (id 0 sentinel prevents zeroed-struct ambiguity). | TC-02/16/20 |
| Repeated execution | Terminal states (Completed/Refunded/Cancelled) irreversible via `inState`; single-resolution arbitration; ledger zeroed atomically before payout; `withdraw` with empty ledger reverts. | TC-11/15; double-fund/double-cancel/double-ship tests |
| Secure Ether handling | Pull payments only; low-level `call` with checked `ok` (no `send`/`transfer` — no 2300-gas stipend breakage); failing payout reverts the whole tx (ledger restored). | TC-08/14; conservation invariant |
| State-transition validation | The 8 transitions of the spec are the only mutations; every transition guarded by `inState`; every illegal transition tested reverts with the precise custom error. | State-machine test groups |
| Denial-of-service | Liveness guaranteed by the two timeout paths — a silent counterparty cannot freeze funds beyond one window. Per-deal isolation: one disputed/stuck deal never blocks others. No unbounded loops over deals (no iteration anywhere). Global pause is owner-controlled and documented (F-02). | TC-06/07; integration test (3 deals, 3 paths) |
| Timestamp limitations | Windows are day-scale (3d/2d); a transaction near the cutoff can be included after it, so the relevant evidence is the inclusion block timestamp. `shippedAt` recorded from `block.timestamp` at transition. Boundary behaviour strict-tested on both sides. | TC-04/05/07 |
| Token / NFT safety | Not applicable — native ETH only (scope decision, documented in README §10). | — |
| Integer arithmetic | Solidity 0.8 checked arithmetic; **no `unchecked` blocks in the contract**; fee `(price * feeBps) / 10_000` cannot overflow for realistic prices and rounds down (by less than 1 wei, F-04); `proceeds = price - fee ≥ 0` always because `fee ≤ price` given `feeBps ≤ 500`. | TC-09; 100% branch coverage |
| On-chain privacy | No personal data stored; `descHash` is a hash (synthetic demo value `keccak256("ipfs://…")`); all test/demo data synthetic per guidelines §14. | Code review |
| Emergency controls | OZ `Pausable`: `pause`/`unpause` owner-only; pause freezes all state changes **including withdrawals** (containment trade-off, F-02). Two-step ownership prevents accidental/irreversible handover to a wrong or zero address (`ZeroAddress` rejected by OZ). | TC-17/18 |

## 5. Residual risks and honest limitations

- **Trusted roles (F-01, F-02).** The arbitrator is expected to rule honestly on off-chain evidence; the owner controls the arbitrator registry and the pause. Every exercise of these powers is attributable on-chain (events), and the fee is capped immutably at 5%, but a malicious owner/arbitrator is not *technically* prevented — only made visible and accountable. A production system would replace these with a decentralised dispute-resolution module (e.g., Kleros-style juror market or multisig governance).
- **No formal verification.** Testing + static analysis demonstrate the absence of *found* defects, not the absence of defects. The 100% coverage and 78-test suite bound the risk but do not eliminate it.
- **Declaration-only shipping (F-03).** The chain cannot verify physical delivery; disputes therefore depend on off-chain evidence quality.
- **Upgrade path.** The contract is immutable by design (no proxy). Any fix requires redeployment and migration — accepted for a course-scale system and stated here rather than hidden.

## 6. Remediation & retest evidence

- All code-level findings discovered during development (boundary off-by-one in time helpers, gas-polluted balance deltas in the demo, missing modifier-application coverage) were fixed and re-verified: **78/78 tests passing**, `EscrowManager.sol` at **100% statements / 100% branches / 100% functions / 100% lines** (solidity-coverage).
- Slither run and dispositions: §3.1 and `slither-output.txt` (tool output with local paths shortened).

## 7. Conclusion

The system contains **no unresolved Critical/High/Medium findings**. The remaining items are documented, deliberate trust assumptions appropriate to a course-scale escrow (trusted arbitrator/owner) or informational properties of the design. Reentrancy, failing-payout, replay, privilege-escalation and deadline-manipulation attacks were all simulated live and contained, and the fund-conservation invariant holds at every asserted checkpoint.
