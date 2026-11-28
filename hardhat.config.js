require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// ---------------------------------------------------------------------------
// SECURITY NOTE (course guidelines, Section 12):
// No private key, seed phrase or API secret is ever stored in this file or
// committed to the repository. All credentials are read from environment
// variables (see .env.example). The submitted package contains no .env file.
// ---------------------------------------------------------------------------

const SEPOLIA_RPC_URL = process.env.SEPOLIA_RPC_URL || "";
const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY || "";
const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY || "";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      evmVersion: "cancun",
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    sepolia: {
      url: SEPOLIA_RPC_URL,
      accounts: DEPLOYER_PRIVATE_KEY ? [DEPLOYER_PRIVATE_KEY] : [],
      chainId: 11155111,
    },
  },
  etherscan: {
    // Etherscan V2 API: one key serves all supported chains via api.etherscan.io/v2
    apiKey: ETHERSCAN_API_KEY,
  },
  sourcify: {
    enabled: false,
  },
  gasReporter: {
    enabled: false,
  },
};
