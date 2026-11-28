# TrustGuard — Role-Based Escrow Smart Contract for P2P Second-Hand Marketplaces

**CSIT5760 Blockchain and Smart Contracts — Individual Final Project**
**Student:** LIU Fangyi · **Student ID:** 21316397 · **Instructor:** RAJKHOWA, Pritom

A Solidity escrow system for peer-to-peer second-hand trades: the buyer deposits the
exact price into the contract, the seller ships, the buyer confirms delivery (or raises a
dispute inside a time window), and an owner-designated arbitrator resolves disputes.
In undisputed deals, time-bounded windows let either the buyer claim a refund after a shipping timeout or the seller claim payment after the dispute deadline.
All payouts use a reentrancy-safe pull-payment ledger, and a capped platform fee (≤ 5%)
is credited to the treasury on release. Deployed and source-verified on **Sepolia**.

---

## 1. Software prerequisites

| Tool | Version used | Purpose |
|---|---|---|
| Node.js | v24.12.0 | Runtime |
| npm | 11.6.2 | Package manager |
| Hardhat | 2.29.1 (Toolbox 5.0.0) | Build/test/deploy |
| Solidity compiler | 0.8.28 (downloaded automatically by Hardhat) | Compilation |
| MetaMask (browser extension) | latest | Testnet wallet for deployment |
| Python + pip (optional) | 3.x | Slither static analysis |

## 2. Installation

```bash
npm ci
```

No other setup is required for local testing. `node_modules/` is excluded from the
submission package (guidelines Section 12); run `npm ci` to restore it.

## 3. Compilation

```bash
npx hardhat compile
```

Compiler settings (must be reused for Etherscan verification):
**solc 0.8.28, optimizer enabled with runs = 200, evmVersion = cancun**.

## 4. Testing

```bash
npx hardhat test          # full suite: positive, negative, boundary, security, integration
npx hardhat coverage      # coverage report (EscrowManager.sol: 100% stmts/branch/funcs/lines)
```

The suite (78 tests) covers:
- **Positive:** full lifecycle paths (confirm, both dispute outcomes, both timeout paths).
- **Negative:** wrong-role and wrong-state calls on every function, ±1 wei deposits,
  non-existent deal ids, paused operation, non-owner administration.
- **Boundary:** exact deadline seconds (window and window+1), zero/1-wei prices,
  fee cap (500 bps), fee floor rounding, repeated operations, empty-ledger withdrawals.
- **Security:** live reentrancy attack (mock attacker contract) blocked; failing payout
  (mock Ether-refusing wallet) reverts with ledger restored; balance-conservation
  invariant checked in accounting tests.

## 5. Deployment

### Local demo (no accounts or funds needed)

```bash
npx hardhat run scripts/demo.js     # end-to-end lifecycle demo with printed evidence
```

### Sepolia (public testnet)

1. Create a **fresh, testnet-only** MetaMask account. Never reuse an account holding
   real funds. Obtain Sepolia ETH from a faucet (e.g. faucets.chain.link).
2. Copy `.env.example` to `.env` and fill in:
   - `SEPOLIA_RPC_URL` — e.g. `https://ethereum-sepolia-rpc.publicnode.com`
   - `DEPLOYER_PRIVATE_KEY` — the testnet account's private key
   - `ETHERSCAN_API_KEY` — for source verification
   > The real `.env` is git-ignored and **must never be submitted** (guidelines Section 12).
3. Deploy and verify:

```bash
npx hardhat run scripts/deploy.js --network sepolia
npx hardhat verify --network sepolia <ADDRESS> 259200 172800 100
```

The deploy script prints every value required by `deployment/deployment-information.txt`
(address, tx hash, block number, compiler settings).

## 6. Deployed contract addresses

| Network | Contract | Address | Etherscan |
|---|---|---|---|
| Sepolia (11155111) | EscrowManager | `0x91CeCc77335cFF2dAefAEf2D1aeDBdb4867A79bF` | https://sepolia.etherscan.io/address/0x91CeCc77335cFF2dAefAEf2D1aeDBdb4867A79bF#code (verified 2026-11-26) |

## 7. External libraries and exact versions

| Library | Version constraint | Resolved version | Used for |
|---|---|---|---|
| `@openzeppelin/contracts` | ^5.0.2 | 5.6.1 | `Ownable2Step`, `ReentrancyGuard`, `Pausable` |
| `hardhat` | ^2.22.16 | 2.29.1 | Build/test/deploy framework |
| `@nomicfoundation/hardhat-toolbox` | 5.0.0 | 5.0.0 | ethers v6, chai matchers, network helpers, coverage, verify |
| `@nomicfoundation/hardhat-verify` | ^2.1.4 | 2.1.4 | Etherscan V2 source verification |
| `dotenv` | ^16.4.5 | 16.6.1 | Environment configuration (no secrets in code) |

OpenZeppelin usage is acknowledged per guidelines Section 15: only the three audited
primitives above are inherited; the escrow logic, state machine, ledger and all custom
errors/events are original work of this project.

## 8. Role and account assumptions

- **Owner (deployer):** manages the arbitrator registry and the emergency pause; receives
  the platform fee. Assumed honest — a documented trusted role (see Limitations).
- **Arbitrator(s):** designated by the owner; resolve disputed deals exactly once each.
- **Buyer:** creates and funds deals, confirms delivery, raises disputes, claims
  shipping-timeout refunds.
- **Seller:** named by the buyer at creation; ships, receives proceeds, claims
  dispute-window releases; may reject (cancel) unfunded deals.
- Local Hardhat accounts are used for tests/demo; a single fresh testnet account is used
  for Sepolia deployment. No real funds anywhere.

## 9. Interacting with the contract

Fastest route — the scripted demo (local network, prints every step and revert):

```bash
npx hardhat run scripts/demo.js
```

Manual route — Remix IDE: deploy `contracts/EscrowManager.sol` (or open the verified
Sepolia address in Remix via "Address" in the Deploy tab) and exercise the lifecycle:

1. `addArbitrator(arbitratorAddr)` *(as owner)*
2. `createDeal(sellerAddr, priceInWei, descHash)` *(as buyer; `descHash` may be
   `0x0000...` or `bytes32(uint256(keccak256("ipfs://...")))`)*
3. `fund(dealId)` *(as buyer, sending exactly `price`)*
4. `markShipped(dealId)` *(as seller)*
5. `confirmDelivery(dealId)` *(as buyer)* — or `raiseDispute(dealId)` then
   `resolveDispute(dealId, releaseToSeller)` *(as arbitrator)*
6. `withdraw()` *(seller/buyer/treasury to pull credited funds)*
7. Read state any time: `getDeal(dealId)`, `pendingWithdrawals(addr)`, `dealCount()`.

## 10. Known limitations

- **Trusted roles:** the arbitrator must act honestly and the owner can pause the system
  and control the arbitrator set. This is an explicit design choice (documented in the
  report), not a decentralised court.
- **Native ETH only:** no ERC-20/ERC-721 settlement (deliberately out of scope).
- **Binary arbitration:** the arbitrator releases to exactly one party; no partial
  splits.
- **Off-chain shipping proof:** `markShipped` is a declaration; real-world delivery
  evidence lives off-chain (optionally hashed via `descHash`).
- **No front end:** interaction is via Hardhat scripts/Remix, which the guidelines
  explicitly permit.
- Fees accrue to the *current* owner at release time. After ownership renunciation, fee credits accrue to the zero address and owner-only operations become unavailable.

## 11. Security considerations

- **Reentrancy:** pull-payment ledger + checks-effects-interactions (ledger zeroed before
  the external call) + `nonReentrant`; validated with a live attacker-contract test.
- **Access control:** deal operations use the relevant caller and lifecycle checks; terminal states are irreversible; a full negative matrix asserts exact custom
  errors.
- **Liveness/DoS:** shipping and dispute windows provide claim paths for undisputed deals. Disputed deals require an arbitrator, and paused deals require the owner to unpause.
- **Ether handling:** exact-value deposits; no `send`/`transfer`; failing payouts revert
  atomically and preserve the claim. A recipient that always rejects ETH cannot collect through this interface; conservation invariant
  `balance == Σ pendingWithdrawals + locked deal value` checked at explicit accounting-test checkpoints.
- **Emergency:** `Pausable` blocks lifecycle operations and withdrawals; `withdraw` is also paused, which
  trades user convenience for containment during an active incident (documented).
- **Timestamps:** windows are coarse (days), so miner timestamp drift (~seconds) is
  immaterial; `tx.origin` is never used.
- Full tool-based (Slither) and manual audit results: see `audit/security-report.md`.
- The package excludes credentials. On-chain demo data is synthetic.

## 12. Repository layout

```
├── contracts/
│   ├── EscrowManager.sol          # core contract (the submitted system)
│   └── mocks/                     # TEST-ONLY attack/failure mocks (never deployed)
├── test/
│   └── EscrowManager.test.js      # 78 tests: positive/negative/boundary/security
├── scripts/
│   ├── deploy.js                  # deployment (local or Sepolia)
│   └── demo.js                    # end-to-end lifecycle demonstration
├── deployment/
│   └── deployment-information.txt # Sepolia deployment record (guidelines Section 5)
├── audit/
│   ├── security-report.md         # tool + manual security audit (findings F-01..F-12)
│   ├── slither-output.txt         # raw Slither output (v0.11.6, solc 0.8.28)
│   └── coverage-output.txt        # full `npx hardhat coverage` run (100% on EscrowManager)
├── screenshots/                   # deployment / verification / testing evidence (see README.txt inside)
├── report/
│   ├── report.tex                 # entry point for the official report template
│   └── HOW-TO-COMPILE.txt         # report compilation instructions
├── demo-output.txt                # captured demo run evidence
├── test-output.txt                # captured `npx hardhat test` run (78 passing)
├── hardhat.config.js
├── .env.example                   # template ONLY — never submit a real .env
└── README.md
```
