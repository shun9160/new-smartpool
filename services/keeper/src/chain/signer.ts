import { nonceManager, type Account, type Address, type Hex, type SignableMessage, type TransactionSerializable } from "viem";
import { privateKeyToAccount, toAccount } from "viem/accounts";

/**
 * KMS など外部の署名者。鍵はクラウドの KMS に置き、Bot のサーバーには平文で置かない（仕様書 4.4）。
 * KMS ベンダーは未確定のため、この interface を実装したクラスを差し込む。
 */
export interface RemoteSigner {
  address: Address;
  signTransaction(tx: TransactionSerializable): Promise<Hex>;
  signMessage?(message: SignableMessage): Promise<Hex>;
}

/** ノンスは Bot 側で一元管理する（viem の nonceManager） */
export function accountFromRemoteSigner(signer: RemoteSigner): Account {
  return toAccount({
    address: signer.address,
    nonceManager,
    signTransaction: (tx) => signer.signTransaction(tx),
    signMessage: async ({ message }) => {
      if (!signer.signMessage) throw new Error("signMessage not supported");
      return signer.signMessage(message);
    },
    signTypedData: async () => {
      throw new Error("signTypedData not supported");
    },
  });
}

/**
 * 開発用のローカル鍵。本番（NODE_ENV=production）では使えない。
 */
export function devAccount(env: NodeJS.ProcessEnv = process.env): Account {
  if (env.NODE_ENV === "production") throw new Error("local private keys are not allowed in production; use a KMS signer");
  const key = env.KEEPER_DEV_PRIVATE_KEY as Hex | undefined;
  if (!key) throw new Error("KEEPER_DEV_PRIVATE_KEY is required in development");
  return privateKeyToAccount(key, { nonceManager });
}
