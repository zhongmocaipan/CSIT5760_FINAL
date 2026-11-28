const hre = require("hardhat");

/**
 * Deploys EscrowManager with the documented configuration.
 *
 * Local:    npx hardhat run scripts/deploy.js
 * Sepolia:  npx hardhat run scripts/deploy.js --network sepolia
 *           (requires SEPOLIA_RPC_URL and DEPLOYER_PRIVATE_KEY in .env)
 *
 * Constructor parameters (also overridable via environment variables):
 *   SHIPPING_WINDOW  seconds the seller has to ship after funding   (default: 3 days)
 *   DISPUTE_WINDOW   seconds the buyer has to confirm/dispute       (default: 2 days)
 *   FEE_BPS          platform fee in basis points, max 500 (5%)     (default: 100 = 1%)
 */
async function main() {
  const shippingWindow = Number(process.env.SHIPPING_WINDOW || 3 * 24 * 60 * 60); // 259200 s
  const disputeWindow = Number(process.env.DISPUTE_WINDOW || 2 * 24 * 60 * 60); // 172800 s
  const feeBps = Number(process.env.FEE_BPS || 100); // 1%

  const [deployer] = await hre.ethers.getSigners();
  const network = await hre.ethers.provider.getNetwork();

  console.log("=== EscrowManager deployment ===");
  console.log(`Network:          ${network.name} (chainId ${network.chainId})`);
  console.log(`Deployer:         ${deployer.address}`);
  console.log(`shippingWindow:   ${shippingWindow} s`);
  console.log(`disputeWindow:    ${disputeWindow} s`);
  console.log(`feeBps:           ${feeBps} (${feeBps / 100} %)`);

  const EscrowManager = await hre.ethers.getContractFactory("EscrowManager");
  const escrow = await EscrowManager.deploy(shippingWindow, disputeWindow, feeBps);
  await escrow.waitForDeployment();

  const address = await escrow.getAddress();
  const deploymentTx = escrow.deploymentTransaction();
  const receipt = await deploymentTx.wait();

  console.log("---");
  console.log(`Contract address: ${address}`);
  console.log(`Tx hash:          ${receipt.hash}`);
  console.log(`Block number:     ${receipt.blockNumber}`);
  console.log(`Compiler:         0.8.28, optimizer enabled (runs=200), evmVersion cancun`);
  console.log("");
  console.log("Record these values in deployment/deployment-information.txt.");
  if (network.chainId === 11155111n) {
    console.log(`Etherscan:        https://sepolia.etherscan.io/address/${address}`);
    console.log("Verify with:");
    console.log(
      `  npx hardhat verify --network sepolia ${address} ${shippingWindow} ${disputeWindow} ${feeBps}`
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
