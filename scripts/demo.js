const hre = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

/**
 * End-to-end demonstration of the full escrow lifecycle on a LOCAL Hardhat
 * network (no real funds involved). Run with:
 *
 *   npx hardhat run scripts/demo.js
 *
 * Scenario A: happy path          create -> fund -> ship -> confirm -> withdraw
 * Scenario B: seller timeout      create -> fund -> (window passes) -> refund
 * Scenario C: dispute + resolve   create -> fund -> ship -> dispute -> arbitrator refunds
 * Scenario D: unauthorized call   stranger tries confirmDelivery -> reverts NotBuyer
 */
async function main() {
  const [owner, buyer, seller, arbitrator, stranger] = await hre.ethers.getSigners();

  const shippingWindow = 3 * 24 * 60 * 60; // 3 days
  const disputeWindow = 2 * 24 * 60 * 60; // 2 days
  const feeBps = 100; // 1%

  const EscrowManager = await hre.ethers.getContractFactory("EscrowManager");
  const escrow = await EscrowManager.deploy(shippingWindow, disputeWindow, feeBps);
  await escrow.waitForDeployment();
  console.log(`EscrowManager deployed at ${await escrow.getAddress()}`);
  console.log(`owner=${owner.address}\nbuyer=${buyer.address}\nseller=${seller.address}\narbitrator=${arbitrator.address}\n`);

  await (await escrow.addArbitrator(arbitrator.address)).wait();
  console.log("[setup] arbitrator registered");

  const price = hre.ethers.parseEther("1.0");
  const descHash = hre.ethers.id("ipfs://QmDemoItemDescription"); // synthetic data only

  const balance = async (addr) => hre.ethers.formatEther(await hre.ethers.provider.getBalance(addr)) + " ETH";
  const ledger = async (addr) => hre.ethers.formatEther(await escrow.pendingWithdrawals(addr)) + " ETH";

  // --- Scenario A: happy path -------------------------------------------
  console.log("\n=== Scenario A: happy path ===");
  await (await escrow.connect(buyer).createDeal(seller.address, price, descHash)).wait();
  console.log("[A1] buyer created deal #1");
  await (await escrow.connect(buyer).fund(1, { value: price })).wait();
  console.log("[A2] buyer funded deal #1 with exactly 1.0 ETH; contract balance =", await balance(await escrow.getAddress()));
  await (await escrow.connect(seller).markShipped(1)).wait();
  console.log("[A3] seller marked shipped");
  await (await escrow.connect(buyer).confirmDelivery(1)).wait();
  console.log("[A4] buyer confirmed delivery -> state Completed");
  console.log("     seller ledger:", await ledger(seller.address), "| treasury ledger:", await ledger(owner.address));
  const sellerBefore = await hre.ethers.provider.getBalance(seller.address);
  const wdReceipt = await (await escrow.connect(seller).withdraw()).wait();
  const sellerAfter = await hre.ethers.provider.getBalance(seller.address);
  const netReceived = sellerAfter - sellerBefore + wdReceipt.gasUsed * wdReceipt.gasPrice;
  console.log("[A5] seller withdrew; net received =", hre.ethers.formatEther(netReceived) + " ETH (exactly 0.99 = price minus 1% fee; gas added back)");

  // --- Scenario B: seller timeout -> refund ------------------------------
  console.log("\n=== Scenario B: seller never ships ===");
  await (await escrow.connect(buyer).createDeal(seller.address, price, descHash)).wait();
  await (await escrow.connect(buyer).fund(2, { value: price })).wait();
  console.log("[B1] deal #2 funded");
  try {
    await escrow.connect(buyer).cancelAfterShippingWindow(2);
  } catch (e) {
    console.log("[B2] early refund attempt correctly reverted:", e.shortMessage || e.message.split("\n")[0]);
  }
  await time.increase(shippingWindow + 1);
  await (await escrow.connect(buyer).cancelAfterShippingWindow(2)).wait();
  console.log("[B3] shipping window passed -> buyer claimed refund; buyer ledger:", await ledger(buyer.address));

  // --- Scenario C: dispute resolved for buyer ----------------------------
  console.log("\n=== Scenario C: dispute + arbitration ===");
  await (await escrow.connect(buyer).createDeal(seller.address, price, descHash)).wait();
  await (await escrow.connect(buyer).fund(3, { value: price })).wait();
  await (await escrow.connect(seller).markShipped(3)).wait();
  await (await escrow.connect(buyer).raiseDispute(3)).wait();
  console.log("[C1] deal #3 shipped then disputed by buyer");
  try {
    await escrow.connect(stranger).resolveDispute(3, true);
  } catch (e) {
    console.log("[C2] stranger tried to resolve -> correctly reverted:", e.shortMessage || e.message.split("\n")[0]);
  }
  await (await escrow.connect(arbitrator).resolveDispute(3, false)).wait();
  console.log("[C3] arbitrator resolved in favour of buyer; buyer ledger:", await ledger(buyer.address));

  // --- Scenario D: access control ----------------------------------------
  console.log("\n=== Scenario D: access control ===");
  try {
    await escrow.connect(stranger).confirmDelivery(3);
  } catch (e) {
    console.log("[D1] stranger confirmDelivery -> correctly reverted:", e.shortMessage || e.message.split("\n")[0]);
  }
  try {
    await escrow.connect(seller).addArbitrator(seller.address);
  } catch (e) {
    console.log("[D2] seller tried to self-appoint as arbitrator -> correctly reverted:", e.shortMessage || e.message.split("\n")[0]);
  }

  const finalDeal = await escrow.getDeal(3);
  console.log("\nFinal state of deal #3:", ["Created", "Funded", "Shipped", "Disputed", "Completed", "Refunded", "Cancelled"][Number(finalDeal.state)]);
  console.log("Demo finished successfully.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
