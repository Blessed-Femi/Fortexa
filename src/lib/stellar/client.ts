import {
  Asset,
  FeeBumpTransaction,
  Horizon,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import type { StellarPaymentRequest } from "@/lib/types/domain";
import { validateMemoValue, type MemoType } from "@/lib/stellar/memo";
import { assertStellarNetworkConfig, getStellarHorizonUrl } from "@/lib/stellar/network-config";

export function getHorizonServer() {
  const { horizonUrl } = assertStellarNetworkConfig();
  return new Horizon.Server(horizonUrl);
}

export async function getNativeBalance(publicKey: string) {
  const server = getHorizonServer();
  const account = await server.loadAccount(publicKey);
  const native = account.balances.find((balance) => balance.asset_type === "native");
  return native?.balance ?? "0";
}

function toSdkMemo(type: MemoType, value: string): Memo {
  switch (type) {
    case "id":
      return Memo.id(value);
    case "hash":
      return Memo.hash(Buffer.from(value, "hex"));
    case "return":
      return Memo.return(Buffer.from(value, "hex"));
    default:
      return Memo.text(value);
  }
}

export async function buildUnsignedPaymentTransaction(request: StellarPaymentRequest, sourcePublicKey: string) {
  const memoType: MemoType = request.memoType ?? "text";
  const rawMemo =
    request.memo !== undefined
      ? request.memo
      : memoType === "text"
        ? "Fortexa payment"
        : "";
  // Refuse an invalid memo before any network call or XDR work, so the failure
  // is a validation error and not a late SDK exception.
  const validation = validateMemoValue(memoType, rawMemo);
  if (!validation.ok) {
    const error = new Error(validation.message) as Error & { code: string; field: string };
    error.code = validation.code;
    error.field = "memo";
    throw error;
  }
  const memoValue = validation.canonicalValue;
  const { networkPassphrase } = assertStellarNetworkConfig();
  const server = getHorizonServer();
  const sourceAccount = await server.loadAccount(sourcePublicKey);

  const transaction = new TransactionBuilder(sourceAccount, {
    fee: (await server.fetchBaseFee()).toString(),
    networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: request.destination,
        asset: Asset.native(),
        amount: request.amountXLM,
      })
    )
    .addMemo(toSdkMemo(memoType, memoValue))
    .setTimeout(180)
    .build();

  return {
    xdr: transaction.toXDR(),
    networkPassphrase,
  };
}

export type SignedXdrSourceResult =
  | {
      ok: true;
      sourceAccount: string;
      isFeeBump: boolean;
      payment: {
        destination: string;
        amountXLM: string;
        asset: "native";
        memo?: string;
        memoType?: MemoType;
      } | null;
    }
  | { ok: false; reason: "malformed" };

/**
 * Decodes a signed transaction XDR (without submitting it to Horizon) and
 * extracts the transaction-level source account.
 *
 * For a regular Transaction, this is `transaction.source`.
 * For a FeeBumpTransaction, the outer envelope's `source`/`feeSource` pays
 * the fee but does not "own" the operations, so we resolve to the inner
 * transaction's source account instead — that's the account whose signed
 * intent actually matches the session wallet.
 *
 * Returns `{ ok: false, reason: "malformed" }` instead of throwing so
 * callers can return a clean 400 response.
 */
function readDecodedMemo(memo: Memo): { type: MemoType; value: string } | null {
  switch (memo.type) {
    case "text": {
      const value = memo.value;
      if (typeof value === "string") {
        return { type: "text", value };
      }
      return Buffer.isBuffer(value)
        ? { type: "text", value: value.toString("utf8") }
        : null;
    }
    case "id":
      return { type: "id", value: String(memo.value) };
    case "hash":
    case "return": {
      const value = memo.value;
      if (Buffer.isBuffer(value)) {
        return { type: memo.type, value: value.toString("hex") };
      }
      return { type: memo.type, value: String(value) };
    }
    default:
      return null;
  }
}

export function decodeSignedXdrSourceAccount(signedXdr: string): SignedXdrSourceResult {
  const { networkPassphrase } = assertStellarNetworkConfig();

  let decoded: Transaction | FeeBumpTransaction;
  try {
    decoded = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  } catch {
    return { ok: false, reason: "malformed" };
  }

  const isFeeBump = decoded instanceof FeeBumpTransaction;
  const transaction: Transaction = isFeeBump
    ? (decoded as FeeBumpTransaction).innerTransaction
    : (decoded as Transaction);

  const operation = transaction.operations.length === 1 ? transaction.operations[0] : undefined;
  const decodedMemo = readDecodedMemo(transaction.memo);
  const payment = operation?.type === "payment" && operation.asset.isNative()
    ? {
        destination: operation.destination,
        amountXLM: operation.amount,
        asset: "native" as const,
        ...(decodedMemo
          ? {
              memo: decodedMemo.value,
              ...(decodedMemo.type === "text" ? {} : { memoType: decodedMemo.type }),
            }
          : {}),
      }
    : null;

  return {
    ok: true,
    sourceAccount: transaction.source,
    isFeeBump,
    payment,
  };
}

export async function submitSignedTransactionXdr(signedXdr: string) {
  const { networkPassphrase } = assertStellarNetworkConfig();
  const server = getHorizonServer();
  const transaction = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  const submitted = await server.submitTransaction(transaction);

  return {
    hash: submitted.hash,
    status: submitted.successful ? "submitted" : "unknown",
    ledger: submitted.ledger,
    resultXdr: submitted.result_xdr,
  };
}

export { getStellarHorizonUrl };

import { Keypair } from "@stellar/stellar-sdk";

export function verifySignedXdrSigner(signedXdr: string, publicKey: string): boolean {
  const { networkPassphrase } = assertStellarNetworkConfig();

  let decoded: Transaction | FeeBumpTransaction;
  try {
    decoded = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  } catch {
    return false;
  }

  if (decoded instanceof FeeBumpTransaction) {
    decoded = decoded.innerTransaction;
  }

  const kp = Keypair.fromPublicKey(publicKey);
  const hash = decoded.hash();
  
  for (const sig of decoded.signatures) {
    try {
      if (kp.verify(hash, sig.signature())) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}
