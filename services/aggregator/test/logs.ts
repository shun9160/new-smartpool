import { encodeAbiParameters, encodeEventTopics, type Abi, type AbiEvent, type Address, type Hex } from "viem";
import { feeDistributorAbi, registryAbi, vaultAbi, vaultFactoryAbi } from "@smartpool/shared";
import type { RawLog } from "../src/indexer/decode.js";
import type { LogSource } from "../src/indexer/indexer.js";

export const FACTORY = "0x00000000000000000000000000000000000000fa" as Address;
export const REGISTRY = "0x00000000000000000000000000000000000000e9" as Address;
export const DISTRIBUTOR = "0x00000000000000000000000000000000000000d1" as Address;
export const OWNER = "0x1111111111111111111111111111111111111111" as Address;
export const VAULT_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
export const TOKEN0 = "0x2222222222222222222222222222222222222222" as Address;
export const TOKEN1 = "0x3333333333333333333333333333333333333333" as Address;
export const POOL = "0x4444444444444444444444444444444444444444" as Address;
export const POOL_ID = `0x${"0".repeat(24)}${POOL.slice(2)}` as Hex;

let txCounter = 0;

/** ABI からイベントログを作る（indexed は topics、それ以外は data） */
export function makeLog(
  abi: Abi,
  eventName: string,
  args: Record<string, unknown>,
  address: Address,
  blockNumber: bigint,
  logIndex = 0,
  timestamp = Date.UTC(2026, 11, 1) + Number(blockNumber) * 2000,
): RawLog {
  const ev = abi.find((x) => x.type === "event" && x.name === eventName) as AbiEvent | undefined;
  if (!ev) throw new Error(`no event ${eventName}`);
  const indexedArgs: Record<string, unknown> = {};
  const dataInputs = [] as AbiEvent["inputs"][number][];
  const dataValues: unknown[] = [];
  for (const input of ev.inputs) {
    if (input.indexed) indexedArgs[input.name!] = args[input.name!];
    else {
      dataInputs.push(input);
      dataValues.push(args[input.name!]);
    }
  }
  const topics = encodeEventTopics({ abi: [ev], eventName, args: indexedArgs } as never) as RawLog["topics"];
  const data = encodeAbiParameters(dataInputs as never, dataValues as never);
  txCounter++;
  return {
    address,
    topics,
    data,
    blockNumber,
    logIndex,
    transactionHash: `0x${txCounter.toString(16).padStart(64, "0")}` as Hex,
    timestamp,
  };
}

export const abis = {
  vault: vaultAbi as Abi,
  factory: vaultFactoryAbi as Abi,
  registry: registryAbi as Abi,
  distributor: feeDistributorAbi as Abi,
};

/** 決めたログを返す偽の取得元 */
export class FakeLogSource implements LogSource {
  calls: { addresses: Address[]; from: bigint; to: bigint }[] = [];
  constructor(public head: bigint, public logs: RawLog[] = []) {}
  async latestBlock() {
    return this.head;
  }
  async blockTimestamp(block: bigint) {
    return Date.UTC(2026, 11, 1) + Number(block) * 2000;
  }
  async getLogs(addresses: Address[], from: bigint, to: bigint) {
    this.calls.push({ addresses, from, to });
    const set = new Set(addresses.map((a) => a.toLowerCase()));
    return this.logs.filter((l) => set.has(l.address.toLowerCase()) && l.blockNumber >= from && l.blockNumber <= to);
  }
}
