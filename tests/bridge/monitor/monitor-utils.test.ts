import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider, TransactionReceipt } from "ethers";
import { RpcError, type RpcProvider } from "starknet";
import {
  checkStarknetTxStatus,
  findMailboxMessageId,
  getEthereumTxStatus,
} from "@/bridge/monitor/utils";
import { BridgeTransferStatus } from "@/bridge/monitor/types";

beforeEach(() => {
  vi.spyOn(console, "debug").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function starkReceipt(overrides: {
  isError?: boolean;
  isReverted?: boolean;
  finality?: "ACCEPTED_ON_L1" | "ACCEPTED_ON_L2" | "RECEIVED";
}): Awaited<ReturnType<RpcProvider["getTransactionReceipt"]>> {
  return {
    isError: () => overrides.isError ?? false,
    isReverted: () => overrides.isReverted ?? false,
    value: {
      finality_status: overrides.finality ?? "RECEIVED",
    },
  } as Awaited<ReturnType<RpcProvider["getTransactionReceipt"]>>;
}

describe("checkStarknetTxStatus", () => {
  it("returns NOT_SUBMITTED_ON_STARKNET when the node has no such transaction", async () => {
    const notFound = new RpcError(
      { code: 29, message: "Transaction hash not found" },
      "starknet_getTransactionReceipt",
      { transaction_hash: "0xabc" }
    );
    const provider = {
      getTransactionReceipt: vi.fn().mockRejectedValue(notFound),
    } as unknown as RpcProvider;

    await expect(checkStarknetTxStatus("0xabc", provider)).resolves.toBe(
      BridgeTransferStatus.NOT_SUBMITTED_ON_STARKNET
    );
  });

  it.each([
    ["a rate limit", new Error("429 Too Many Requests")],
    ["a server error", new Error("503 Service Unavailable")],
    ["a timeout", new Error("ETIMEDOUT")],
    [
      "an RPC error that is not about the hash",
      new RpcError(
        { code: 24, message: "Block not found" },
        "starknet_getTransactionReceipt",
        { transaction_hash: "0xabc" }
      ),
    ],
  ])("rethrows %s instead of reporting a status", async (_name, error) => {
    const provider = {
      getTransactionReceipt: vi.fn().mockRejectedValue(error),
    } as unknown as RpcProvider;

    await expect(checkStarknetTxStatus("0xabc", provider)).rejects.toBe(error);
  });

  it("maps ACCEPTED_ON_L1 to COMPLETED_ON_STARKNET", async () => {
    const provider = {
      getTransactionReceipt: vi
        .fn()
        .mockResolvedValue(starkReceipt({ finality: "ACCEPTED_ON_L1" })),
    } as unknown as RpcProvider;

    await expect(checkStarknetTxStatus("0x1", provider)).resolves.toBe(
      BridgeTransferStatus.COMPLETED_ON_STARKNET
    );
  });

  it("maps ACCEPTED_ON_L2 to CONFIRMED_ON_STARKNET", async () => {
    const provider = {
      getTransactionReceipt: vi
        .fn()
        .mockResolvedValue(starkReceipt({ finality: "ACCEPTED_ON_L2" })),
    } as unknown as RpcProvider;

    await expect(checkStarknetTxStatus("0x1", provider)).resolves.toBe(
      BridgeTransferStatus.CONFIRMED_ON_STARKNET
    );
  });

  it("maps pending finality to SUBMITTED_ON_STARKNET", async () => {
    const provider = {
      getTransactionReceipt: vi
        .fn()
        .mockResolvedValue(starkReceipt({ finality: "RECEIVED" })),
    } as unknown as RpcProvider;

    await expect(checkStarknetTxStatus("0x1", provider)).resolves.toBe(
      BridgeTransferStatus.SUBMITTED_ON_STARKNET
    );
  });

  it("returns ERROR when receipt is error or reverted", async () => {
    const err = {
      getTransactionReceipt: vi
        .fn()
        .mockResolvedValue(starkReceipt({ isError: true })),
    } as unknown as RpcProvider;
    const rev = {
      getTransactionReceipt: vi
        .fn()
        .mockResolvedValue(starkReceipt({ isReverted: true })),
    } as unknown as RpcProvider;

    await expect(checkStarknetTxStatus("0x1", err)).resolves.toBe(
      BridgeTransferStatus.ERROR
    );
    await expect(checkStarknetTxStatus("0x1", rev)).resolves.toBe(
      BridgeTransferStatus.ERROR
    );
  });
});

describe("getEthereumTxStatus", () => {
  const txHash =
    "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  it("returns NOT_SUBMITTED_ON_L1 when tx and receipt are missing", async () => {
    const provider = {
      getTransactionReceipt: vi.fn().mockResolvedValue(null),
      getTransaction: vi.fn().mockResolvedValue(null),
    } as unknown as Provider;

    const { status, receipt } = await getEthereumTxStatus(txHash, provider);
    expect(status).toBe(BridgeTransferStatus.NOT_SUBMITTED_ON_L1);
    expect(receipt).toBeNull();
  });

  it("returns SUBMITTED_ON_L1 when receipt missing but tx exists", async () => {
    const provider = {
      getTransactionReceipt: vi.fn().mockResolvedValue(null),
      getTransaction: vi.fn().mockResolvedValue({ hash: txHash }),
    } as unknown as Provider;

    const { status, receipt } = await getEthereumTxStatus(txHash, provider);
    expect(status).toBe(BridgeTransferStatus.SUBMITTED_ON_L1);
    expect(receipt).toBeNull();
  });

  it("returns ERROR when mined receipt has failure status", async () => {
    const bad = { status: 0 } as TransactionReceipt;
    const provider = {
      getTransactionReceipt: vi.fn().mockResolvedValue(bad),
    } as unknown as Provider;

    const { status, receipt } = await getEthereumTxStatus(txHash, provider);
    expect(status).toBe(BridgeTransferStatus.ERROR);
    expect(receipt).toBe(bad);
  });

  it("returns CONFIRMED_ON_L1 for successful mined receipt", async () => {
    const ok = { status: 1 } as TransactionReceipt;
    const provider = {
      getTransactionReceipt: vi.fn().mockResolvedValue(ok),
    } as unknown as Provider;

    const { status, receipt } = await getEthereumTxStatus(txHash, provider);
    expect(status).toBe(BridgeTransferStatus.CONFIRMED_ON_L1);
    expect(receipt).toBe(ok);
  });
});

describe("findMailboxMessageId", () => {
  const MAILBOX =
    "0x00000000000000000000000000000000000000000000000000000000000abc";
  const KEY = "0xd15";
  // message id 0x1_0000_0000_0000_0000_0000_0000_0000_0002 as a u256
  const dispatch = (from: string, low = "0x2", high = "0x1") => ({
    from_address: from,
    keys: [KEY],
    data: [low, high],
  });

  it("reads the message id from the mailbox's DispatchId event", () => {
    expect(findMailboxMessageId([dispatch(MAILBOX)], MAILBOX, KEY)).toBe(
      "0x100000000000000000000000000000002"
    );
  });

  it("compares the emitter by value, not by padding", () => {
    expect(findMailboxMessageId([dispatch("0xabc")], MAILBOX, KEY)).not.toBe(
      null
    );
  });

  it("ignores a DispatchId emitted by any other contract", () => {
    // A forged event first in the receipt must not shadow the real one.
    const forged = dispatch("0xbad", "0x9", "0x9");
    expect(findMailboxMessageId([forged], MAILBOX, KEY)).toBe(null);
    expect(
      findMailboxMessageId([forged, dispatch(MAILBOX)], MAILBOX, KEY)
    ).toBe("0x100000000000000000000000000000002");
  });

  it("returns null when the mailbox event has no u256 payload", () => {
    expect(
      findMailboxMessageId(
        [{ from_address: MAILBOX, keys: [KEY], data: ["0x2"] }],
        MAILBOX,
        KEY
      )
    ).toBe(null);
  });
});
