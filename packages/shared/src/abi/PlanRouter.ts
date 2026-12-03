// 自動生成（contracts/scripts/export-abi.mjs）。手で編集しない
export const planRouterAbi = [
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "legIndex",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "actualBps",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "targetBps",
        "type": "uint256"
      }
    ],
    "name": "AllocationOutOfTolerance",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InvalidAllocation",
    "type": "error"
  },
  {
    "inputs": [
      {
        "components": [
          {
            "internalType": "bytes32",
            "name": "poolId",
            "type": "bytes32"
          },
          {
            "internalType": "uint16",
            "name": "weightBps",
            "type": "uint16"
          },
          {
            "internalType": "uint16",
            "name": "rangeWidthBps",
            "type": "uint16"
          }
        ],
        "internalType": "struct Types.AllocationLeg[]",
        "name": "legs",
        "type": "tuple[]"
      },
      {
        "internalType": "uint256[]",
        "name": "legValues",
        "type": "uint256[]"
      },
      {
        "internalType": "uint16",
        "name": "toleranceBps",
        "type": "uint16"
      }
    ],
    "name": "checkAllocation",
    "outputs": [],
    "stateMutability": "pure",
    "type": "function"
  },
  {
    "inputs": [
      {
        "components": [
          {
            "internalType": "bytes32",
            "name": "poolId",
            "type": "bytes32"
          },
          {
            "internalType": "uint16",
            "name": "weightBps",
            "type": "uint16"
          },
          {
            "internalType": "uint16",
            "name": "rangeWidthBps",
            "type": "uint16"
          }
        ],
        "internalType": "struct Types.AllocationLeg[]",
        "name": "legs",
        "type": "tuple[]"
      }
    ],
    "name": "hashAllocation",
    "outputs": [
      {
        "internalType": "bytes32",
        "name": "",
        "type": "bytes32"
      }
    ],
    "stateMutability": "pure",
    "type": "function"
  }
] as const;
