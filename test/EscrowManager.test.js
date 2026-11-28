const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

// ---------------------------------------------------------------------------
// Shared constants (mirror scripts/deploy.js defaults)
// ---------------------------------------------------------------------------
const SHIPPING_WINDOW = 259200; // 3 days in seconds
const DISPUTE_WINDOW = 172800; // 2 days in seconds
const FEE_BPS = 100; // 1 %
const PRICE = ethers.parseEther("1");
const FEE = (PRICE * BigInt(FEE_BPS)) / 10000n; // 0.01 ETH
const PROCEEDS = PRICE - FEE; // 0.99 ETH
const DESC_HASH = ethers.id("ipfs://QmSyntheticItemDescription"); // synthetic data only

const State = {
  Created: 0n,
  Funded: 1n,
  Shipped: 2n,
  Disputed: 3n,
  Completed: 4n,
  Refunded: 5n,
  Cancelled: 6n,
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
async function deployFixture() {
  const [owner, buyer, seller, arbitrator, stranger] = await ethers.getSigners();
  const EscrowManager = await ethers.getContractFactory("EscrowManager");
  const escrow = await EscrowManager.deploy(SHIPPING_WINDOW, DISPUTE_WINDOW, FEE_BPS);
  await escrow.waitForDeployment();
  await escrow.addArbitrator(arbitrator.address);
  return { escrow, owner, buyer, seller, arbitrator, stranger };
}

async function createdFixture() {
  const ctx = await deployFixture();
  await ctx.escrow.connect(ctx.buyer).createDeal(ctx.seller.address, PRICE, DESC_HASH);
  return ctx;
}

async function fundedFixture() {
  const ctx = await createdFixture();
  await ctx.escrow.connect(ctx.buyer).fund(1, { value: PRICE });
  return ctx;
}

async function shippedFixture() {
  const ctx = await fundedFixture();
  await ctx.escrow.connect(ctx.seller).markShipped(1);
  return ctx;
}

async function disputedFixture() {
  const ctx = await shippedFixture();
  await ctx.escrow.connect(ctx.buyer).raiseDispute(1);
  return ctx;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
/** Conservation invariant: contract balance == ledgers + value locked in active deals. */
async function assertConservation(escrow, accounts) {
  const balance = await ethers.provider.getBalance(await escrow.getAddress());
  let expected = 0n;
  for (const a of accounts) {
    expected += await escrow.pendingWithdrawals(typeof a === "string" ? a : a.address);
  }
  const count = await escrow.dealCount();
  for (let id = 1n; id <= count; id++) {
    const d = await escrow.getDeal(id);
    if (d.state === State.Funded || d.state === State.Shipped || d.state === State.Disputed) {
      expected += d.price;
    }
  }
  expect(balance, "conservation invariant violated").to.equal(expected);
}

/** Exact ether received by the tx signer (adds gas cost back). */
async function netReceived(txPromise, signer) {
  const before = await ethers.provider.getBalance(signer.address);
  const receipt = await (await txPromise).wait();
  const after = await ethers.provider.getBalance(signer.address);
  return after - before + receipt.gasUsed * receipt.gasPrice;
}

async function impersonate(address, funder) {
  await network.provider.send("hardhat_impersonateAccount", [address]);
  await funder.sendTransaction({ to: address, value: ethers.parseEther("0.1") });
  return ethers.getSigner(address);
}

// ===========================================================================
describe("EscrowManager", function () {
  // -------------------------------------------------------------------------
  describe("1. Deployment and configuration", function () {
    it("sets immutables, owner and initial deal counter", async function () {
      const { escrow, owner } = await loadFixture(deployFixture);
      expect(await escrow.shippingWindow()).to.equal(BigInt(SHIPPING_WINDOW));
      expect(await escrow.disputeWindow()).to.equal(BigInt(DISPUTE_WINDOW));
      expect(await escrow.feeBps()).to.equal(BigInt(FEE_BPS));
      expect(await escrow.owner()).to.equal(owner.address);
      expect(await escrow.nextDealId()).to.equal(1n);
      expect(await escrow.dealCount()).to.equal(0n);
    });

    it("reverts when feeBps exceeds the 5% cap (501)", async function () {
      const F = await ethers.getContractFactory("EscrowManager");
      await expect(F.deploy(SHIPPING_WINDOW, DISPUTE_WINDOW, 501))
        .to.be.revertedWithCustomError(F, "InvalidFee");
    });

    it("accepts the maximum fee (500 bps) - boundary", async function () {
      const F = await ethers.getContractFactory("EscrowManager");
      const m = await F.deploy(SHIPPING_WINDOW, DISPUTE_WINDOW, 500);
      expect(await m.feeBps()).to.equal(500n);
    });

    it("reverts on zero shipping or dispute window", async function () {
      const F = await ethers.getContractFactory("EscrowManager");
      await expect(F.deploy(0, DISPUTE_WINDOW, FEE_BPS))
        .to.be.revertedWithCustomError(F, "InvalidWindow");
      await expect(F.deploy(SHIPPING_WINDOW, 0, FEE_BPS))
        .to.be.revertedWithCustomError(F, "InvalidWindow");
    });
  });

  // -------------------------------------------------------------------------
  describe("2. createDeal", function () {
    it("creates a deal with correct storage and event (positive)", async function () {
      const { escrow, buyer, seller } = await loadFixture(deployFixture);
      await expect(escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH))
        .to.emit(escrow, "DealCreated")
        .withArgs(1n, buyer.address, seller.address, PRICE, DESC_HASH);

      const d = await escrow.getDeal(1);
      expect(d.buyer).to.equal(buyer.address);
      expect(d.seller).to.equal(seller.address);
      expect(d.price).to.equal(PRICE);
      expect(d.state).to.equal(State.Created);
      expect(d.descHash).to.equal(DESC_HASH);
      expect(d.createdAt).to.be.greaterThan(0n);
      expect(d.fundedAt).to.equal(0n);
      expect(await escrow.dealCount()).to.equal(1n);
    });

    it("assigns sequential ids", async function () {
      const { escrow, buyer, seller } = await loadFixture(deployFixture);
      await escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH);
      await expect(escrow.connect(buyer).createDeal(seller.address, 2n * PRICE, DESC_HASH))
        .to.emit(escrow, "DealCreated")
        .withArgs(2n, buyer.address, seller.address, 2n * PRICE, DESC_HASH);
      expect(await escrow.dealCount()).to.equal(2n);
    });

    it("reverts for zero seller address (negative)", async function () {
      const { escrow, buyer } = await loadFixture(deployFixture);
      await expect(escrow.connect(buyer).createDeal(ethers.ZeroAddress, PRICE, DESC_HASH))
        .to.be.revertedWithCustomError(escrow, "ZeroAddress");
    });

    it("reverts for zero price (boundary)", async function () {
      const { escrow, buyer, seller } = await loadFixture(deployFixture);
      await expect(escrow.connect(buyer).createDeal(seller.address, 0, DESC_HASH))
        .to.be.revertedWithCustomError(escrow, "ZeroPrice");
    });

    it("accepts price of 1 wei (boundary)", async function () {
      const { escrow, buyer, seller } = await loadFixture(deployFixture);
      await expect(escrow.connect(buyer).createDeal(seller.address, 1, DESC_HASH)).to.not.be.reverted;
    });

    it("reverts while paused", async function () {
      const { escrow, owner, buyer, seller } = await loadFixture(deployFixture);
      await escrow.connect(owner).pause();
      await expect(escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH))
        .to.be.revertedWithCustomError(escrow, "EnforcedPause");
    });
  });

  // -------------------------------------------------------------------------
  describe("3. cancelDeal (seller rejection before funding)", function () {
    it("seller cancels a Created deal (positive)", async function () {
      const { escrow, seller } = await loadFixture(createdFixture);
      await expect(escrow.connect(seller).cancelDeal(1))
        .to.emit(escrow, "DealCancelled")
        .withArgs(1n);
      expect((await escrow.getDeal(1)).state).to.equal(State.Cancelled);
    });

    it("buyer cannot cancel (negative - NotSeller)", async function () {
      const { escrow, buyer } = await loadFixture(createdFixture);
      await expect(escrow.connect(buyer).cancelDeal(1))
        .to.be.revertedWithCustomError(escrow, "NotSeller");
    });

    it("stranger cannot cancel (negative - NotSeller)", async function () {
      const { escrow, stranger } = await loadFixture(createdFixture);
      await expect(escrow.connect(stranger).cancelDeal(1))
        .to.be.revertedWithCustomError(escrow, "NotSeller");
    });

    it("cannot cancel after funding (wrong state)", async function () {
      const { escrow, seller } = await loadFixture(fundedFixture);
      await expect(escrow.connect(seller).cancelDeal(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Funded);
    });

    it("cannot cancel twice (terminal state, repeated operation)", async function () {
      const { escrow, seller } = await loadFixture(createdFixture);
      await escrow.connect(seller).cancelDeal(1);
      await expect(escrow.connect(seller).cancelDeal(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Cancelled);
    });

    it("reverts for non-existent deal ids (boundary: 0 and beyond)", async function () {
      const { escrow, seller } = await loadFixture(deployFixture);
      await expect(escrow.connect(seller).cancelDeal(0))
        .to.be.revertedWithCustomError(escrow, "NonExistentDeal");
      await expect(escrow.connect(seller).cancelDeal(99))
        .to.be.revertedWithCustomError(escrow, "NonExistentDeal");
    });

    it("funding a cancelled deal reverts (state ordering)", async function () {
      const { escrow, buyer, seller } = await loadFixture(createdFixture);
      await escrow.connect(seller).cancelDeal(1);
      await expect(escrow.connect(buyer).fund(1, { value: PRICE }))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Cancelled);
    });
  });

  // -------------------------------------------------------------------------
  describe("4. fund", function () {
    it("exact deposit funds the deal (positive)", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(createdFixture);
      await expect(escrow.connect(buyer).fund(1, { value: PRICE })).to.emit(escrow, "DealFunded");
      const d = await escrow.getDeal(1);
      expect(d.state).to.equal(State.Funded);
      expect(d.fundedAt).to.be.greaterThan(0n);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(PRICE);
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("DealFunded event carries amount and timestamp", async function () {
      const { escrow, buyer } = await loadFixture(createdFixture);
      const tx = await escrow.connect(buyer).fund(1, { value: PRICE });
      const receipt = await tx.wait();
      const d = await escrow.getDeal(1);
      await expect(tx).to.emit(escrow, "DealFunded").withArgs(1n, PRICE, d.fundedAt);
      expect(receipt.blockNumber).to.be.greaterThan(0);
    });

    it("reverts when overpaying by 1 wei (boundary - ValueMismatch)", async function () {
      const { escrow, buyer } = await loadFixture(createdFixture);
      await expect(escrow.connect(buyer).fund(1, { value: PRICE + 1n }))
        .to.be.revertedWithCustomError(escrow, "ValueMismatch")
        .withArgs(PRICE, PRICE + 1n);
    });

    it("reverts when underpaying by 1 wei (boundary - ValueMismatch)", async function () {
      const { escrow, buyer } = await loadFixture(createdFixture);
      await expect(escrow.connect(buyer).fund(1, { value: PRICE - 1n }))
        .to.be.revertedWithCustomError(escrow, "ValueMismatch")
        .withArgs(PRICE, PRICE - 1n);
    });

    it("reverts when sender is not the buyer (negative - NotBuyer)", async function () {
      const { escrow, seller, stranger } = await loadFixture(createdFixture);
      await expect(escrow.connect(seller).fund(1, { value: PRICE }))
        .to.be.revertedWithCustomError(escrow, "NotBuyer");
      await expect(escrow.connect(stranger).fund(1, { value: PRICE }))
        .to.be.revertedWithCustomError(escrow, "NotBuyer");
    });

    it("cannot fund twice (repeated operation - WrongState)", async function () {
      const { escrow, buyer } = await loadFixture(fundedFixture);
      await expect(escrow.connect(buyer).fund(1, { value: PRICE }))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Funded);
    });

    it("reverts while paused and no ether is taken", async function () {
      const { escrow, owner, buyer } = await loadFixture(createdFixture);
      await escrow.connect(owner).pause();
      await expect(escrow.connect(buyer).fund(1, { value: PRICE }))
        .to.be.revertedWithCustomError(escrow, "EnforcedPause");
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
    });

    it("conservation invariant holds after funding", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(fundedFixture);
      await assertConservation(escrow, [buyer, seller, owner]);
    });
  });

  // -------------------------------------------------------------------------
  describe("5. markShipped and the shipping window", function () {
    it("seller ships within the window (positive)", async function () {
      const { escrow, seller } = await loadFixture(fundedFixture);
      const tx = await escrow.connect(seller).markShipped(1);
      const d = await escrow.getDeal(1);
      expect(d.state).to.equal(State.Shipped);
      await expect(tx).to.emit(escrow, "DealShipped").withArgs(1n, d.shippedAt);
    });

    it("shipping at exactly fundedAt + window succeeds (boundary)", async function () {
      const { escrow, seller } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW));
      await expect(escrow.connect(seller).markShipped(1)).to.not.be.reverted;
    });

    it("shipping 1 second after the window reverts (boundary - WindowExpired)", async function () {
      const { escrow, seller } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW) + 1n);
      await expect(escrow.connect(seller).markShipped(1))
        .to.be.revertedWithCustomError(escrow, "WindowExpired");
    });

    it("buyer cannot ship (negative - NotSeller)", async function () {
      const { escrow, buyer } = await loadFixture(fundedFixture);
      await expect(escrow.connect(buyer).markShipped(1))
        .to.be.revertedWithCustomError(escrow, "NotSeller");
    });

    it("shipping before funding reverts (wrong state)", async function () {
      const { escrow, seller } = await loadFixture(createdFixture);
      await expect(escrow.connect(seller).markShipped(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Created);
    });
  });

  // -------------------------------------------------------------------------
  describe("6. confirmDelivery and fee accounting", function () {
    it("buyer confirms: seller and treasury ledgers credited exactly (positive)", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(shippedFixture);
      const tx = await escrow.connect(buyer).confirmDelivery(1);
      await expect(tx).to.emit(escrow, "DeliveryConfirmed").withArgs(1n);
      await expect(tx).to.emit(escrow, "FundsReleased").withArgs(1n, PROCEEDS, FEE);
      expect((await escrow.getDeal(1)).state).to.equal(State.Completed);
      expect(await escrow.pendingWithdrawals(seller.address)).to.equal(PROCEEDS);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(FEE);
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("seller cannot confirm delivery (negative - NotBuyer)", async function () {
      const { escrow, seller } = await loadFixture(shippedFixture);
      await expect(escrow.connect(seller).confirmDelivery(1))
        .to.be.revertedWithCustomError(escrow, "NotBuyer");
    });

    it("confirming before shipping reverts (wrong state)", async function () {
      const { escrow, buyer } = await loadFixture(fundedFixture);
      await expect(escrow.connect(buyer).confirmDelivery(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Funded);
    });

    it("confirming a disputed deal reverts (arbitrator decides)", async function () {
      const { escrow, buyer } = await loadFixture(disputedFixture);
      await expect(escrow.connect(buyer).confirmDelivery(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Disputed);
    });

    it("confirming twice reverts (repeated operation)", async function () {
      const { escrow, buyer } = await loadFixture(shippedFixture);
      await escrow.connect(buyer).confirmDelivery(1);
      await expect(escrow.connect(buyer).confirmDelivery(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Completed);
    });

    it("fee rounding floors in favour of the seller (boundary: 101 wei @ 1%)", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(deployFixture);
      await escrow.connect(buyer).createDeal(seller.address, 101n, DESC_HASH);
      await escrow.connect(buyer).fund(1, { value: 101n });
      await escrow.connect(seller).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      // floor(101 * 100 / 10000) = 1 wei fee, 100 wei proceeds
      expect(await escrow.pendingWithdrawals(seller.address)).to.equal(100n);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(1n);
    });

    it("zero-fee deployment pays the seller in full", async function () {
      const [owner, buyer, seller] = await ethers.getSigners();
      const F = await ethers.getContractFactory("EscrowManager");
      const escrow = await F.deploy(SHIPPING_WINDOW, DISPUTE_WINDOW, 0);
      await escrow.waitForDeployment();
      await escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(1, { value: PRICE });
      await escrow.connect(seller).markShipped(1);
      const tx = await escrow.connect(buyer).confirmDelivery(1);
      await expect(tx).to.emit(escrow, "FundsReleased").withArgs(1n, PRICE, 0n);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(0n);
    });

    it("maximum fee (500 bps) is honoured", async function () {
      const [owner, buyer, seller] = await ethers.getSigners();
      const F = await ethers.getContractFactory("EscrowManager");
      const escrow = await F.deploy(SHIPPING_WINDOW, DISPUTE_WINDOW, 500);
      await escrow.waitForDeployment();
      await escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(1, { value: PRICE });
      await escrow.connect(seller).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      expect(await escrow.pendingWithdrawals(seller.address)).to.equal(PRICE - PRICE / 20n);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(PRICE / 20n);
    });
  });

  // -------------------------------------------------------------------------
  describe("7. raiseDispute and the dispute window", function () {
    it("buyer disputes within the window (positive)", async function () {
      const { escrow, buyer } = await loadFixture(shippedFixture);
      const tx = await escrow.connect(buyer).raiseDispute(1);
      await expect(tx).to.emit(escrow, "DisputeRaised").withArgs(1n, buyer.address);
      expect((await escrow.getDeal(1)).state).to.equal(State.Disputed);
    });

    it("disputing at exactly shippedAt + window succeeds (boundary)", async function () {
      const { escrow, buyer } = await loadFixture(shippedFixture);
      const shippedAt = (await escrow.getDeal(1)).shippedAt;
      await time.setNextBlockTimestamp(shippedAt + BigInt(DISPUTE_WINDOW));
      await expect(escrow.connect(buyer).raiseDispute(1)).to.not.be.reverted;
    });

    it("disputing 1 second after the window reverts (boundary - WindowExpired)", async function () {
      const { escrow, buyer } = await loadFixture(shippedFixture);
      const shippedAt = (await escrow.getDeal(1)).shippedAt;
      await time.setNextBlockTimestamp(shippedAt + BigInt(DISPUTE_WINDOW) + 1n);
      await expect(escrow.connect(buyer).raiseDispute(1))
        .to.be.revertedWithCustomError(escrow, "WindowExpired");
    });

    it("seller cannot raise a dispute (negative - NotBuyer)", async function () {
      const { escrow, seller } = await loadFixture(shippedFixture);
      await expect(escrow.connect(seller).raiseDispute(1))
        .to.be.revertedWithCustomError(escrow, "NotBuyer");
    });

    it("disputing an unshipped deal reverts (wrong state)", async function () {
      const { escrow, buyer } = await loadFixture(fundedFixture);
      await expect(escrow.connect(buyer).raiseDispute(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Funded);
    });
  });

  // -------------------------------------------------------------------------
  describe("8. cancelAfterShippingWindow (seller-timeout refund)", function () {
    it("before the window expires it reverts (boundary - WindowNotExpired)", async function () {
      const { escrow, buyer } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW)); // exactly at deadline: still not expired
      await expect(escrow.connect(buyer).cancelAfterShippingWindow(1))
        .to.be.revertedWithCustomError(escrow, "WindowNotExpired");
    });

    it("after the window the buyer is refunded (positive)", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW) + 1n);
      const tx = await escrow.connect(buyer).cancelAfterShippingWindow(1);
      await expect(tx).to.emit(escrow, "DealRefunded").withArgs(1n, PRICE);
      const d = await escrow.getDeal(1);
      expect(d.state).to.equal(State.Refunded);
      expect(await escrow.pendingWithdrawals(buyer.address)).to.equal(PRICE);
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("seller cannot claim the buyer's refund (negative - NotBuyer)", async function () {
      const { escrow, seller } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW) + 1n);
      await expect(escrow.connect(seller).cancelAfterShippingWindow(1))
        .to.be.revertedWithCustomError(escrow, "NotBuyer");
    });

    it("shipping after the refund is impossible (terminal state)", async function () {
      const { escrow, buyer, seller } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW) + 1n);
      await escrow.connect(buyer).cancelAfterShippingWindow(1);
      await expect(escrow.connect(seller).markShipped(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Refunded);
    });

    it("refunding twice reverts (repeated operation)", async function () {
      const { escrow, buyer } = await loadFixture(fundedFixture);
      const fundedAt = (await escrow.getDeal(1)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW) + 1n);
      await escrow.connect(buyer).cancelAfterShippingWindow(1);
      await expect(escrow.connect(buyer).cancelAfterShippingWindow(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Refunded);
    });
  });

  // -------------------------------------------------------------------------
  describe("9. releaseAfterDisputeWindow (inactive-buyer release)", function () {
    it("before the window expires it reverts (boundary - WindowNotExpired)", async function () {
      const { escrow, seller } = await loadFixture(shippedFixture);
      const shippedAt = (await escrow.getDeal(1)).shippedAt;
      await time.setNextBlockTimestamp(shippedAt + BigInt(DISPUTE_WINDOW)); // exactly at deadline
      await expect(escrow.connect(seller).releaseAfterDisputeWindow(1))
        .to.be.revertedWithCustomError(escrow, "WindowNotExpired");
    });

    it("after the window the seller is credited (positive)", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(shippedFixture);
      const shippedAt = (await escrow.getDeal(1)).shippedAt;
      await time.setNextBlockTimestamp(shippedAt + BigInt(DISPUTE_WINDOW) + 1n);
      const tx = await escrow.connect(seller).releaseAfterDisputeWindow(1);
      await expect(tx).to.emit(escrow, "FundsReleased").withArgs(1n, PROCEEDS, FEE);
      expect((await escrow.getDeal(1)).state).to.equal(State.Completed);
      expect(await escrow.pendingWithdrawals(seller.address)).to.equal(PROCEEDS);
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("buyer cannot self-release (negative - NotSeller)", async function () {
      const { escrow, buyer } = await loadFixture(shippedFixture);
      const shippedAt = (await escrow.getDeal(1)).shippedAt;
      await time.setNextBlockTimestamp(shippedAt + BigInt(DISPUTE_WINDOW) + 1n);
      await expect(escrow.connect(buyer).releaseAfterDisputeWindow(1))
        .to.be.revertedWithCustomError(escrow, "NotSeller");
    });

    it("release is blocked once a dispute is open (wrong state)", async function () {
      const { escrow, seller } = await loadFixture(disputedFixture);
      const shippedAt = (await escrow.getDeal(1)).shippedAt;
      await time.setNextBlockTimestamp(shippedAt + BigInt(DISPUTE_WINDOW) + 1n);
      await expect(escrow.connect(seller).releaseAfterDisputeWindow(1))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Disputed);
    });
  });

  // -------------------------------------------------------------------------
  describe("10. resolveDispute (arbitration)", function () {
    it("arbitrator releases to seller (positive)", async function () {
      const { escrow, buyer, seller, arbitrator, owner } = await loadFixture(disputedFixture);
      const tx = await escrow.connect(arbitrator).resolveDispute(1, true);
      await expect(tx).to.emit(escrow, "DisputeResolved").withArgs(1n, true, PRICE);
      await expect(tx).to.emit(escrow, "FundsReleased").withArgs(1n, PROCEEDS, FEE);
      expect((await escrow.getDeal(1)).state).to.equal(State.Completed);
      expect(await escrow.pendingWithdrawals(seller.address)).to.equal(PROCEEDS);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(FEE);
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("arbitrator refunds the buyer in full, no fee (positive)", async function () {
      const { escrow, buyer, seller, arbitrator, owner } = await loadFixture(disputedFixture);
      const tx = await escrow.connect(arbitrator).resolveDispute(1, false);
      await expect(tx).to.emit(escrow, "DisputeResolved").withArgs(1n, false, PRICE);
      expect((await escrow.getDeal(1)).state).to.equal(State.Refunded);
      expect(await escrow.pendingWithdrawals(buyer.address)).to.equal(PRICE);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(0n);
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("stranger cannot resolve (negative - NotArbitrator)", async function () {
      const { escrow, stranger } = await loadFixture(disputedFixture);
      await expect(escrow.connect(stranger).resolveDispute(1, true))
        .to.be.revertedWithCustomError(escrow, "NotArbitrator");
    });

    it("buyer and seller cannot resolve their own dispute (negative - NotArbitrator)", async function () {
      const { escrow, buyer, seller } = await loadFixture(disputedFixture);
      await expect(escrow.connect(buyer).resolveDispute(1, false))
        .to.be.revertedWithCustomError(escrow, "NotArbitrator");
      await expect(escrow.connect(seller).resolveDispute(1, true))
        .to.be.revertedWithCustomError(escrow, "NotArbitrator");
    });

    it("non-arbitrator owner cannot resolve (role separation)", async function () {
      const { escrow, owner } = await loadFixture(disputedFixture);
      await expect(escrow.connect(owner).resolveDispute(1, true))
        .to.be.revertedWithCustomError(escrow, "NotArbitrator");
    });

    it("removed arbitrator loses the role (negative after removal)", async function () {
      const { escrow, owner, arbitrator } = await loadFixture(disputedFixture);
      await escrow.connect(owner).removeArbitrator(arbitrator.address);
      await expect(escrow.connect(arbitrator).resolveDispute(1, true))
        .to.be.revertedWithCustomError(escrow, "NotArbitrator");
    });

    it("resolving a non-disputed deal reverts (wrong state)", async function () {
      const { escrow, arbitrator } = await loadFixture(shippedFixture);
      await expect(escrow.connect(arbitrator).resolveDispute(1, true))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Shipped);
    });

    it("resolving twice reverts (single-resolution guard)", async function () {
      const { escrow, arbitrator } = await loadFixture(disputedFixture);
      await escrow.connect(arbitrator).resolveDispute(1, true);
      await expect(escrow.connect(arbitrator).resolveDispute(1, false))
        .to.be.revertedWithCustomError(escrow, "WrongState")
        .withArgs(State.Completed);
    });
  });

  // -------------------------------------------------------------------------
  describe("11. withdraw (pull payments)", function () {
    it("seller withdraws exact proceeds; ledger zeroed; event emitted", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(shippedFixture);
      await escrow.connect(buyer).confirmDelivery(1);
      const escrowAddr = await escrow.getAddress();
      const received = await netReceived(escrow.connect(seller).withdraw(), seller);
      expect(received).to.equal(PROCEEDS);
      expect(await escrow.pendingWithdrawals(seller.address)).to.equal(0n);
      expect(await ethers.provider.getBalance(escrowAddr)).to.equal(FEE); // only treasury fee left
      await assertConservation(escrow, [buyer, seller, owner]);
    });

    it("WithdrawalPaid event carries account and amount", async function () {
      const { escrow, buyer, seller } = await loadFixture(shippedFixture);
      await escrow.connect(buyer).confirmDelivery(1);
      await expect(escrow.connect(seller).withdraw())
        .to.emit(escrow, "WithdrawalPaid")
        .withArgs(seller.address, PROCEEDS);
    });

    it("withdraw with empty ledger reverts (boundary - NothingToWithdraw)", async function () {
      const { escrow, stranger } = await loadFixture(deployFixture);
      await expect(escrow.connect(stranger).withdraw())
        .to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
    });

    it("withdrawing twice reverts (repeated operation)", async function () {
      const { escrow, buyer, seller } = await loadFixture(shippedFixture);
      await escrow.connect(buyer).confirmDelivery(1);
      await escrow.connect(seller).withdraw();
      await expect(escrow.connect(seller).withdraw())
        .to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
    });

    it("failing payout reverts with TransferFailed and restores the ledger", async function () {
      const { escrow, buyer } = await loadFixture(deployFixture);
      const Refuser = await ethers.getContractFactory("EtherRefuser");
      const refuser = await Refuser.deploy();
      await refuser.waitForDeployment();
      const refuserAddr = await refuser.getAddress();

      // Buyer opens a deal whose seller is the refusing contract.
      await escrow.connect(buyer).createDeal(refuserAddr, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(1, { value: PRICE });

      // Impersonate the refuser to ship. It cannot receive plain ETH, so gas
      // is provided with hardhat_setBalance instead of a value transfer.
      await network.provider.send("hardhat_impersonateAccount", [refuserAddr]);
      await network.provider.send("hardhat_setBalance", [refuserAddr, "0x16345785D8A0000"]); // 0.1 ETH
      const refuserSigner = await ethers.getSigner(refuserAddr);

      // Ship as the refuser, then confirm as buyer.
      await escrow.connect(refuserSigner).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      expect(await escrow.pendingWithdrawals(refuserAddr)).to.equal(PROCEEDS);

      // Payout must fail and roll back cleanly.
      await expect(escrow.connect(refuserSigner).withdraw())
        .to.be.revertedWithCustomError(escrow, "TransferFailed");
      expect(await escrow.pendingWithdrawals(refuserAddr)).to.equal(PROCEEDS); // restored
      await network.provider.send("hardhat_stopImpersonatingAccount", [refuserAddr]);
    });

    it("reentrancy attack on withdraw is blocked (security test)", async function () {
      const { escrow, buyer } = await loadFixture(deployFixture);
      const Attacker = await ethers.getContractFactory("ReentrancyAttacker");
      const attacker = await Attacker.deploy(await escrow.getAddress());
      await attacker.waitForDeployment();
      const attackerAddr = await attacker.getAddress();

      await escrow.connect(buyer).createDeal(attackerAddr, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(1, { value: PRICE });

      // Impersonate the attacker contract to ship; provide gas deterministically.
      await network.provider.send("hardhat_impersonateAccount", [attackerAddr]);
      await network.provider.send("hardhat_setBalance", [attackerAddr, "0x16345785D8A0000"]); // 0.1 ETH
      const attackerSigner = await ethers.getSigner(attackerAddr);
      await escrow.connect(attackerSigner).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      expect(await escrow.pendingWithdrawals(attackerAddr)).to.equal(PROCEEDS);

      // Trigger withdrawal; the receive() hook attempts to re-enter.
      await attacker.connect(attackerSigner).startAttack();

      expect(await attacker.reentryAttempted()).to.equal(true);
      expect(await attacker.reentryBlocked()).to.equal(true);
      expect(await attacker.reentrySucceeded()).to.equal(false);
      expect(await escrow.pendingWithdrawals(attackerAddr)).to.equal(0n); // paid exactly once
      // Only the treasury fee remains in the contract.
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(FEE);
      await network.provider.send("hardhat_stopImpersonatingAccount", [attackerAddr]);
    });

    it("withdraw reverts while paused", async function () {
      const { escrow, buyer, seller, owner } = await loadFixture(shippedFixture);
      await escrow.connect(buyer).confirmDelivery(1);
      await escrow.connect(owner).pause();
      await expect(escrow.connect(seller).withdraw())
        .to.be.revertedWithCustomError(escrow, "EnforcedPause");
      await escrow.connect(owner).unpause();
      await expect(escrow.connect(seller).withdraw()).to.not.be.reverted; // funds not lost
    });
  });

  // -------------------------------------------------------------------------
  describe("12. Arbitrator registry and ownership", function () {
    it("owner adds and removes arbitrators with events", async function () {
      const { escrow, owner, stranger } = await loadFixture(deployFixture);
      await expect(escrow.connect(owner).addArbitrator(stranger.address))
        .to.emit(escrow, "ArbitratorUpdated")
        .withArgs(stranger.address, true);
      expect(await escrow.arbitrators(stranger.address)).to.equal(true);
      await expect(escrow.connect(owner).removeArbitrator(stranger.address))
        .to.emit(escrow, "ArbitratorUpdated")
        .withArgs(stranger.address, false);
      expect(await escrow.arbitrators(stranger.address)).to.equal(false);
    });

    it("adding the zero address reverts (input validation)", async function () {
      const { escrow, owner } = await loadFixture(deployFixture);
      await expect(escrow.connect(owner).addArbitrator(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(escrow, "ZeroAddress");
    });

    it("non-owner cannot manage arbitrators (negative)", async function () {
      const { escrow, stranger } = await loadFixture(deployFixture);
      await expect(escrow.connect(stranger).addArbitrator(stranger.address))
        .to.be.revertedWithCustomError(escrow, "OwnableUnauthorizedAccount")
        .withArgs(stranger.address);
    });

    it("ownership transfer is two-step (Ownable2Step)", async function () {
      const { escrow, owner, buyer } = await loadFixture(deployFixture);
      await escrow.connect(owner).transferOwnership(buyer.address);
      expect(await escrow.owner()).to.equal(owner.address); // not yet transferred
      await escrow.connect(buyer).acceptOwnership();
      expect(await escrow.owner()).to.equal(buyer.address);
    });

    it("pending fee is credited to the current owner at release time", async function () {
      const { escrow, owner, buyer, seller } = await loadFixture(shippedFixture);
      await escrow.connect(owner).transferOwnership(buyer.address);
      await escrow.connect(buyer).acceptOwnership();
      await escrow.connect(buyer).confirmDelivery(1);
      // buyer is both confirmer and new treasury in this scenario
      expect(await escrow.pendingWithdrawals(buyer.address)).to.equal(FEE);
      expect(await escrow.pendingWithdrawals(owner.address)).to.equal(0n);
    });
  });

  // -------------------------------------------------------------------------
  describe("13. Pause behaviour", function () {
    it("only owner can pause/unpause; invalid transitions revert", async function () {
      const { escrow, owner, stranger } = await loadFixture(deployFixture);
      await expect(escrow.connect(stranger).pause())
        .to.be.revertedWithCustomError(escrow, "OwnableUnauthorizedAccount");
      await expect(escrow.connect(owner).unpause())
        .to.be.revertedWithCustomError(escrow, "ExpectedPause");
      await escrow.connect(owner).pause();
      await expect(escrow.connect(owner).pause())
        .to.be.revertedWithCustomError(escrow, "EnforcedPause");
      await escrow.connect(owner).unpause();
      expect(await escrow.paused()).to.equal(false);
    });

    it("paused contract blocks lifecycle functions but keeps funds safe", async function () {
      const { escrow, owner, buyer, seller } = await loadFixture(fundedFixture);
      await escrow.connect(owner).pause();
      await expect(escrow.connect(seller).markShipped(1))
        .to.be.revertedWithCustomError(escrow, "EnforcedPause");
      await expect(escrow.connect(buyer).cancelAfterShippingWindow(1))
        .to.be.revertedWithCustomError(escrow, "EnforcedPause");
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(PRICE);
    });
  });

  // -------------------------------------------------------------------------
  describe("14. Integration: multi-deal lifecycle with conservation invariant", function () {
    it("three deals through different paths keep the books balanced", async function () {
      const { escrow, owner, buyer, seller, arbitrator } = await loadFixture(deployFixture);
      const accounts = [owner, buyer, seller, arbitrator];

      // Deal 1: happy path -> completed, both parties withdraw.
      await escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(1, { value: PRICE });
      await escrow.connect(seller).markShipped(1);
      await escrow.connect(buyer).confirmDelivery(1);
      await assertConservation(escrow, accounts);
      await escrow.connect(seller).withdraw();
      await escrow.connect(owner).withdraw(); // treasury fee
      await assertConservation(escrow, accounts);

      // Deal 2: seller never ships -> timeout refund.
      await escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(2, { value: PRICE });
      const fundedAt = (await escrow.getDeal(2)).fundedAt;
      await time.setNextBlockTimestamp(fundedAt + BigInt(SHIPPING_WINDOW) + 1n);
      await escrow.connect(buyer).cancelAfterShippingWindow(2);
      await assertConservation(escrow, accounts);
      await escrow.connect(buyer).withdraw();
      await assertConservation(escrow, accounts);

      // Deal 3: dispute resolved in favour of the seller.
      await escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH);
      await escrow.connect(buyer).fund(3, { value: PRICE });
      await escrow.connect(seller).markShipped(3);
      await escrow.connect(buyer).raiseDispute(3);
      await assertConservation(escrow, accounts);
      await escrow.connect(arbitrator).resolveDispute(3, true);
      await assertConservation(escrow, accounts);

      // Final accounting: everything deposited has been paid out or is owed.
      expect((await escrow.getDeal(1)).state).to.equal(State.Completed);
      expect((await escrow.getDeal(2)).state).to.equal(State.Refunded);
      expect((await escrow.getDeal(3)).state).to.equal(State.Completed);
      expect(await escrow.dealCount()).to.equal(3n);
    });
  });

  // -------------------------------------------------------------------------
  describe("15. Cross-function guard matrix", function () {
    it("every deal function reverts NonExistentDeal for id 0 (boundary)", async function () {
      const { escrow, buyer, seller, arbitrator } = await loadFixture(deployFixture);
      const calls = [
        () => escrow.connect(seller).cancelDeal(0),
        () => escrow.connect(buyer).fund(0, { value: PRICE }),
        () => escrow.connect(seller).markShipped(0),
        () => escrow.connect(buyer).confirmDelivery(0),
        () => escrow.connect(buyer).raiseDispute(0),
        () => escrow.connect(buyer).cancelAfterShippingWindow(0),
        () => escrow.connect(seller).releaseAfterDisputeWindow(0),
        () => escrow.connect(arbitrator).resolveDispute(0, true),
        () => escrow.getDeal(0),
      ];
      for (const call of calls) {
        await expect(call()).to.be.revertedWithCustomError(escrow, "NonExistentDeal");
      }
    });

    it("every lifecycle and withdrawal function reverts EnforcedPause while paused (matrix)", async function () {
      const { escrow, owner, buyer, seller, arbitrator } = await loadFixture(shippedFixture);
      await escrow.connect(owner).pause();
      // Pause is checked first, so even wrong-state/wrong-window calls surface EnforcedPause.
      const calls = [
        () => escrow.connect(buyer).createDeal(seller.address, PRICE, DESC_HASH),
        () => escrow.connect(seller).cancelDeal(1),
        () => escrow.connect(buyer).fund(1, { value: PRICE }),
        () => escrow.connect(seller).markShipped(1),
        () => escrow.connect(buyer).confirmDelivery(1),
        () => escrow.connect(buyer).raiseDispute(1),
        () => escrow.connect(buyer).cancelAfterShippingWindow(1),
        () => escrow.connect(seller).releaseAfterDisputeWindow(1),
        () => escrow.connect(arbitrator).resolveDispute(1, true),
        () => escrow.connect(seller).withdraw(),
      ];
      for (const call of calls) {
        await expect(call()).to.be.revertedWithCustomError(escrow, "EnforcedPause");
      }
      // Funds remain untouched while paused.
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(PRICE);
    });

    it("non-owner cannot remove arbitrators or unpause (negative)", async function () {
      const { escrow, owner, stranger, arbitrator } = await loadFixture(deployFixture);
      await expect(escrow.connect(stranger).removeArbitrator(arbitrator.address))
        .to.be.revertedWithCustomError(escrow, "OwnableUnauthorizedAccount")
        .withArgs(stranger.address);
      await escrow.connect(owner).pause();
      await expect(escrow.connect(stranger).unpause())
        .to.be.revertedWithCustomError(escrow, "OwnableUnauthorizedAccount")
        .withArgs(stranger.address);
    });
  });
});
