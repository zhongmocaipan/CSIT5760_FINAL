// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title EscrowManager (TrustGuard)
 * @author LIU Fangyi (21316397) - CSIT5760 Individual Project
 * @notice Role-based escrow for peer-to-peer second-hand marketplace trades.
 *
 * Deal lifecycle (guarded state machine):
 *
 *   Created --fund(buyer, exact price)--> Funded
 *   Created --cancelDeal(seller)--> Cancelled                     [terminal]
 *   Funded  --markShipped(seller, within shippingWindow)--> Shipped
 *   Funded  --cancelAfterShippingWindow(buyer)--> Refunded        [terminal]
 *   Shipped --confirmDelivery(buyer)--> Completed                 [terminal]
 *   Shipped --raiseDispute(buyer, within disputeWindow)--> Disputed
 *   Shipped --releaseAfterDisputeWindow(seller)--> Completed      [terminal]
 *   Disputed--resolveDispute(arbitrator)--> Completed | Refunded  [terminal]
 *
 * Ether handling:
 *  - Deposits must equal the deal price exactly (no over/under-payment).
 *  - All payouts use a pull-payment ledger (`pendingWithdrawals`) following
 *    checks-effects-interactions: the ledger is zeroed BEFORE the external
 *    call, and `withdraw` is additionally protected by `nonReentrant`.
 *  - A platform fee (`feeBps`, capped at construction, max 5%) is credited to
 *    the owner (treasury) ledger whenever funds are released to a seller.
 *  - Conservation invariant: contract balance == sum(pendingWithdrawals)
 *    + value locked in non-terminal deals.
 *
 * Liveness: time-bounded windows prevent either party from freezing funds.
 * If the seller does not ship within `shippingWindow` the buyer can claim a
 * refund; if the buyer neither confirms nor disputes within `disputeWindow`
 * after shipping, the seller can claim the release.
 */
contract EscrowManager is Ownable2Step, ReentrancyGuard, Pausable {
    // -----------------------------------------------------------------------
    // Types
    // -----------------------------------------------------------------------

    /// @notice Lifecycle states of a deal. The first three are active,
    ///         Completed/Refunded/Cancelled are terminal and irreversible.
    enum DealState {
        Created, // deal proposed by buyer, awaiting funding
        Funded, // price deposited into escrow, awaiting shipment
        Shipped, // seller declared shipment, awaiting confirmation/dispute
        Disputed, // buyer raised a dispute, awaiting arbitration
        Completed, // funds released to seller (terminal)
        Refunded, // funds returned to buyer (terminal)
        Cancelled // seller rejected the deal before funding (terminal)
    }

    /// @notice Full on-chain record of one deal.
    struct Deal {
        address buyer; // party that created and funds the deal
        address seller; // party that ships and may receive the price
        uint256 price; // exact deposit required, in wei
        DealState state; // current lifecycle state
        uint64 createdAt; // block.timestamp of createDeal
        uint64 fundedAt; // block.timestamp of fund (0 until funded)
        uint64 shippedAt; // block.timestamp of markShipped (0 until shipped)
        bytes32 descHash; // optional hash (e.g. IPFS CID) of the off-chain item description
    }

    // -----------------------------------------------------------------------
    // Constants and immutables
    // -----------------------------------------------------------------------

    /// @notice Basis-point denominator (100% = 10000 bps).
    uint256 public constant BPS_DENOMINATOR = 10_000;
    /// @notice Hard cap for the platform fee: 500 bps = 5%.
    uint256 public constant MAX_FEE_BPS = 500;

    /// @notice Seconds after funding within which the seller must ship.
    uint256 public immutable shippingWindow;
    /// @notice Seconds after shipping within which the buyer must confirm or dispute.
    uint256 public immutable disputeWindow;
    /// @notice Platform fee in basis points, charged when funds are released to the seller.
    uint256 public immutable feeBps;

    // -----------------------------------------------------------------------
    // Storage
    // -----------------------------------------------------------------------

    /// @notice Deal ids are assigned sequentially starting from 1, so id 0 is
    ///         an unambiguous "does not exist" sentinel.
    uint256 public nextDealId = 1;

    /// @notice All deals by id.
    mapping(uint256 => Deal) public deals;

    /// @notice Pull-payment ledger: amount of wei each account may withdraw.
    mapping(address => uint256) public pendingWithdrawals;

    /// @notice Registry of accounts allowed to resolve disputes.
    mapping(address => bool) public arbitrators;

    // -----------------------------------------------------------------------
    // Events (every significant state change emits one)
    // -----------------------------------------------------------------------

    event DealCreated(
        uint256 indexed dealId,
        address indexed buyer,
        address indexed seller,
        uint256 price,
        bytes32 descHash
    );
    event DealFunded(uint256 indexed dealId, uint256 amount, uint64 fundedAt);
    event DealCancelled(uint256 indexed dealId);
    event DealShipped(uint256 indexed dealId, uint64 shippedAt);
    event DeliveryConfirmed(uint256 indexed dealId);
    event DisputeRaised(uint256 indexed dealId, address indexed by);
    event DisputeResolved(uint256 indexed dealId, bool releasedToSeller, uint256 amount);
    event FundsReleased(uint256 indexed dealId, uint256 sellerProceeds, uint256 fee);
    event DealRefunded(uint256 indexed dealId, uint256 amount);
    event WithdrawalPaid(address indexed account, uint256 amount);
    event ArbitratorUpdated(address indexed arbitrator, bool active);

    // -----------------------------------------------------------------------
    // Custom errors (cheap, precise reverts asserted by the test suite)
    // -----------------------------------------------------------------------

    error NonExistentDeal();
    error NotBuyer();
    error NotSeller();
    error NotArbitrator();
    error WrongState(DealState current);
    error ValueMismatch(uint256 expected, uint256 provided);
    error WindowExpired(); // action required an open window, but it has closed
    error WindowNotExpired(); // action required a closed window, but it is still open
    error TransferFailed();
    error ZeroAddress();
    error ZeroPrice();
    error NothingToWithdraw();
    error InvalidFee();
    error InvalidWindow();

    // -----------------------------------------------------------------------
    // Modifiers
    // -----------------------------------------------------------------------

    /// @dev Loads the deal or reverts; every state-changing entry point uses it.
    modifier dealExists(uint256 dealId) {
        if (dealId == 0 || dealId >= nextDealId) revert NonExistentDeal();
        _;
    }

    modifier onlyBuyerOf(uint256 dealId) {
        if (msg.sender != deals[dealId].buyer) revert NotBuyer();
        _;
    }

    modifier onlySellerOf(uint256 dealId) {
        if (msg.sender != deals[dealId].seller) revert NotSeller();
        _;
    }

    modifier inState(uint256 dealId, DealState expected) {
        DealState current = deals[dealId].state;
        if (current != expected) revert WrongState(current);
        _;
    }

    // -----------------------------------------------------------------------
    // Constructor
    // -----------------------------------------------------------------------

    /**
     * @param shippingWindow_ seconds the seller has to ship after funding (> 0)
     * @param disputeWindow_  seconds the buyer has to confirm/dispute after shipping (> 0)
     * @param feeBps_         platform fee in basis points, capped at MAX_FEE_BPS (5%)
     */
    constructor(uint256 shippingWindow_, uint256 disputeWindow_, uint256 feeBps_) Ownable(msg.sender) {
        if (shippingWindow_ == 0 || disputeWindow_ == 0) revert InvalidWindow();
        if (feeBps_ > MAX_FEE_BPS) revert InvalidFee();
        shippingWindow = shippingWindow_;
        disputeWindow = disputeWindow_;
        feeBps = feeBps_;
    }

    // -----------------------------------------------------------------------
    // Deal lifecycle
    // -----------------------------------------------------------------------

    /**
     * @notice Buyer proposes a deal with a named seller (transition row 1: -> Created).
     * @param seller  recipient of the funds on successful completion
     * @param price   exact amount the buyer must later deposit, in wei (> 0)
     * @param descHash optional off-chain description hash (e.g. IPFS CID); bytes32(0) if unused
     * @return dealId id of the newly created deal
     */
    function createDeal(
        address seller,
        uint256 price,
        bytes32 descHash
    ) external whenNotPaused returns (uint256 dealId) {
        if (seller == address(0)) revert ZeroAddress();
        if (price == 0) revert ZeroPrice();

        dealId = nextDealId++;
        deals[dealId] = Deal({
            buyer: msg.sender,
            seller: seller,
            price: price,
            state: DealState.Created,
            createdAt: uint64(block.timestamp),
            fundedAt: 0,
            shippedAt: 0,
            descHash: descHash
        });

        emit DealCreated(dealId, msg.sender, seller, price, descHash);
    }

    /**
     * @notice Seller rejects a proposed deal before it is funded
     *         (transition row: Created -> Cancelled, terminal).
     */
    function cancelDeal(uint256 dealId)
        external
        whenNotPaused
        dealExists(dealId)
        onlySellerOf(dealId)
        inState(dealId, DealState.Created)
    {
        deals[dealId].state = DealState.Cancelled;
        emit DealCancelled(dealId);
    }

    /**
     * @notice Buyer deposits the exact price into escrow
     *         (transition row: Created -> Funded).
     * @dev Over- and under-payments revert; no partial funding. No external
     *      call happens here, so no reentrancy surface exists.
     */
    function fund(uint256 dealId)
        external
        payable
        whenNotPaused
        dealExists(dealId)
        onlyBuyerOf(dealId)
        inState(dealId, DealState.Created)
    {
        Deal storage d = deals[dealId];
        if (msg.value != d.price) revert ValueMismatch(d.price, msg.value);

        // Effects before any (nonexistent) interaction; state first.
        d.state = DealState.Funded;
        d.fundedAt = uint64(block.timestamp);

        emit DealFunded(dealId, msg.value, d.fundedAt);
    }

    /**
     * @notice Seller declares the item shipped
     *         (transition row: Funded -> Shipped).
     * @dev Must happen within `shippingWindow` seconds after funding;
     *      afterwards the buyer gains the right to a refund.
     */
    function markShipped(uint256 dealId)
        external
        whenNotPaused
        dealExists(dealId)
        onlySellerOf(dealId)
        inState(dealId, DealState.Funded)
    {
        Deal storage d = deals[dealId];
        if (block.timestamp > uint256(d.fundedAt) + shippingWindow) revert WindowExpired();

        d.state = DealState.Shipped;
        d.shippedAt = uint64(block.timestamp);

        emit DealShipped(dealId, d.shippedAt);
    }

    /**
     * @notice Buyer confirms delivery; the seller is credited (price minus fee)
     *         and the treasury is credited the fee
     *         (transition row: Shipped -> Completed, terminal).
     */
    function confirmDelivery(uint256 dealId)
        external
        whenNotPaused
        dealExists(dealId)
        onlyBuyerOf(dealId)
        inState(dealId, DealState.Shipped)
    {
        emit DeliveryConfirmed(dealId);
        _releaseToSeller(deals[dealId], dealId);
    }

    /**
     * @notice Buyer raises a dispute within `disputeWindow` seconds after
     *         shipping (transition row: Shipped -> Disputed).
     */
    function raiseDispute(uint256 dealId)
        external
        whenNotPaused
        dealExists(dealId)
        onlyBuyerOf(dealId)
        inState(dealId, DealState.Shipped)
    {
        Deal storage d = deals[dealId];
        if (block.timestamp > uint256(d.shippedAt) + disputeWindow) revert WindowExpired();

        d.state = DealState.Disputed;
        emit DisputeRaised(dealId, msg.sender);
    }

    /**
     * @notice Buyer claims a refund when the seller failed to ship within
     *         `shippingWindow` (transition row: Funded -> Refunded, terminal).
     */
    function cancelAfterShippingWindow(uint256 dealId)
        external
        whenNotPaused
        dealExists(dealId)
        onlyBuyerOf(dealId)
        inState(dealId, DealState.Funded)
    {
        Deal storage d = deals[dealId];
        if (block.timestamp <= uint256(d.fundedAt) + shippingWindow) revert WindowNotExpired();

        d.state = DealState.Refunded;
        pendingWithdrawals[d.buyer] += d.price;

        emit DealRefunded(dealId, d.price);
    }

    /**
     * @notice Seller claims release when the buyer neither confirmed nor
     *         disputed within `disputeWindow` after shipping
     *         (transition row: Shipped -> Completed, terminal).
     */
    function releaseAfterDisputeWindow(uint256 dealId)
        external
        whenNotPaused
        dealExists(dealId)
        onlySellerOf(dealId)
        inState(dealId, DealState.Shipped)
    {
        Deal storage d = deals[dealId];
        if (block.timestamp <= uint256(d.shippedAt) + disputeWindow) revert WindowNotExpired();

        _releaseToSeller(d, dealId);
    }

    /**
     * @notice Arbitrator resolves a disputed deal exactly once
     *         (transition row: Disputed -> Completed | Refunded, terminal).
     * @param releaseToSeller true: seller receives price minus fee;
     *                        false: buyer receives a full refund (no fee).
     */
    function resolveDispute(uint256 dealId, bool releaseToSeller)
        external
        whenNotPaused
        dealExists(dealId)
        inState(dealId, DealState.Disputed)
    {
        if (!arbitrators[msg.sender]) revert NotArbitrator();
        Deal storage d = deals[dealId];

        if (releaseToSeller) {
            _releaseToSeller(d, dealId);
        } else {
            d.state = DealState.Refunded;
            pendingWithdrawals[d.buyer] += d.price;
        }

        emit DisputeResolved(dealId, releaseToSeller, d.price);
    }

    // -----------------------------------------------------------------------
    // Pull payments
    // -----------------------------------------------------------------------

    /**
     * @notice Withdraw the caller's full credited balance.
     * @dev Checks-effects-interactions: the ledger is zeroed BEFORE the
     *      external call; `nonReentrant` additionally blocks re-entry. A
     *      failing transfer reverts the whole transaction, restoring the
     *      ledger (no funds are lost).
     */
    function withdraw() external nonReentrant whenNotPaused {
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        pendingWithdrawals[msg.sender] = 0;

        (bool ok, ) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();

        emit WithdrawalPaid(msg.sender, amount);
    }

    // -----------------------------------------------------------------------
    // Administration
    // -----------------------------------------------------------------------

    /// @notice Owner designates an arbitrator.
    function addArbitrator(address account) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        arbitrators[account] = true;
        emit ArbitratorUpdated(account, true);
    }

    /// @notice Owner removes an arbitrator. Removing an arbitrator does not
    ///         affect deals already in Disputed state until resolved; the
    ///         owner can appoint a replacement.
    function removeArbitrator(address account) external onlyOwner {
        arbitrators[account] = false;
        emit ArbitratorUpdated(account, false);
    }

    /// @notice Emergency lever: freezes all state-changing functions.
    ///         Trust assumption: the owner is honest; documented in the report.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Lifts an emergency pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    // -----------------------------------------------------------------------
    // Views
    // -----------------------------------------------------------------------

    /// @notice Full deal record (the auto-getter of a mapping with a struct
    ///         omits nothing here, but an explicit view is friendlier to UIs).
    function getDeal(uint256 dealId) external view dealExists(dealId) returns (Deal memory) {
        return deals[dealId];
    }

    /// @notice Number of deals created so far.
    function dealCount() external view returns (uint256) {
        return nextDealId - 1;
    }

    // -----------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------

    /**
     * @dev Completes the deal and credits the seller's ledger (price minus
     *      fee) and the treasury's ledger (fee). All effects, no external
     *      calls: actual Ether movement happens only via `withdraw`.
     */
    function _releaseToSeller(Deal storage d, uint256 dealId) internal {
        d.state = DealState.Completed;

        uint256 fee = (d.price * feeBps) / BPS_DENOMINATOR;
        uint256 proceeds = d.price - fee;

        pendingWithdrawals[d.seller] += proceeds;
        if (fee > 0) {
            pendingWithdrawals[owner()] += fee;
        }

        emit FundsReleased(dealId, proceeds, fee);
    }
}
