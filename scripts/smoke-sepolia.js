const hre = require("hardhat");

/**
 * Post-deployment smoke test against an ALREADY DEPLOYED EscrowManager on
 * Sepolia. Uses one wallet as buyer == seller == arbitrator == owner (allowed
 * by the contract; only the zero address is rejected), so the full lifecycle
 * runs from a single testnet account.
 *
 *   npx hardhat run scripts/smoke-sepolia.js --network sepolia
 *
 * Reads the address from env ADDR (or edit DEFAULT_ADDR below).
 * Synthetic demo data only (guidelines Section 14). 0.01 test ETH used.
 */
const DEFAULT_ADDR = "0x91CeCc77335cFF2dAefAEf2D1aeDBdb4867A79bF";

async function main() {
  const addr = process.env.ADDR || DEFAULT_ADDR;
  const [deployer] = await hre.ethers.getSigners();
  const escrow = await hre.ethers.getContractAt("EscrowManager", addr, deployer);

  const log = (step, tx, extra = "") => {
    console.log(`\n[${step}] tx: ${tx.hash}`);
    if (extra) console.log(`         ${extra}`);
  };

  console.log(`Contract: ${addr}`);
  console.log(`Account : ${deployer.address}`);
  console.log(`Balance : ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(deployer.address))} ETH\n`);

  // 1. register self as arbitrator (idempotent-ish: skip if reverts Duplicate)
  try {
    log("1 addArbitrator", await (await escrow.addArbitrator(deployer.address)).wait());
  } catch (e) {
    console.log("\n[1 addArbitrator] already registered or skipped:", e.reason || e.shortMessage);
  }

  // 2. createDeal(seller=self, 0.01 ETH, synthetic description hash)
  const descHash = hre.ethers.id("ipfs://trustguard-synthetic-demo-listing-001");
  const price = hre.ethers.parseEther("0.01");
  const t2 = await (await escrow.createDeal(deployer.address, price, descHash)).wait();
  const dealId = await escrow.dealCount(); // ids are sequential from 1; count == latest id after create
  log("2 createDeal", t2, `dealId=${dealId} price=0.01 ETH descHash=${descHash}`);

  // 3. fund with EXACT value
  log("3 fund", await (await escrow.fund(dealId, { value: price })).wait(), "value = 0.01 ETH (exact)");

  // 4. markShipped
  log("4 markShipped", await (await escrow.markShipped(dealId)).wait());

  // 5. confirmDelivery  (seller ledger += 0.0099, treasury/owner += 0.0001; same wallet here)
  log("5 confirmDelivery", await (await escrow.confirmDelivery(dealId)).wait(),
      "expected credits: 0.0099 seller + 0.0001 fee (same address)");

  // 6. withdraw
  const before = await hre.ethers.provider.getBalance(deployer.address);
  const t6 = await (await escrow.withdraw()).wait();
  const after = await hre.ethers.provider.getBalance(deployer.address);
  log("6 withdraw", t6,
      `received = ${hre.ethers.formatEther(after - before + t6.gasUsed * t6.gasPrice)} ETH (net of this tx's gas)`);

  // verification reads
  console.log("\n--- post-state checks ---");
  const d = await escrow.getDeal(dealId);
  console.log(`deal.state      = ${d.state} (4 = Completed)`);
  console.log(`pendingWithdraw = ${await escrow.pendingWithdrawals(deployer.address)} wei (0 = fully paid out)`);
  console.log(`contract balance= ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(addr))} ETH`);
  console.log("\nSMOKE TEST COMPLETE - record the six tx hashes above in deployment/deployment-information.txt");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
