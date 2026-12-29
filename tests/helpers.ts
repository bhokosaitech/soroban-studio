import { Keypair, xdr } from "@stellar/stellar-sdk";
import type { RunContext, RunLogEvent } from "@/lib/server/engine/types";
import { getServerNetwork, type ServerNetwork } from "@/lib/server/stellar/network";
import type { Workflow } from "@/lib/workflow";

type NodeInput = [id: string, type: string, data?: Record<string, unknown>];
type EdgeInput = [source: string, target: string, sourceHandle?: string];

export function workflow(nodes: NodeInput[], edges: EdgeInput[] = [], network: "testnet" | "mainnet" = "testnet"): Workflow {
  return {
    version: 1,
    meta: { name: "Test", network },
    nodes: nodes.map(([id, type, data = {}]) => ({ id, type, position: { x: 0, y: 0 }, data })),
    edges: edges.map(([source, target, sourceHandle]) => ({ id: `${source}-${target}`, source, target, sourceHandle })),
  };
}

/** A run context whose Soroban RPC is replaced by the given fake methods. */
export function runContext(sorobanRpc: Record<string, unknown> = {}) {
  const logs: Omit<RunLogEvent, "at">[] = [];
  const source = Keypair.random();
  const ctx: RunContext = {
    net: { ...getServerNetwork("testnet"), sorobanRpc: sorobanRpc as unknown as ServerNetwork["sorobanRpc"] },
    currentAccount: source,
    outputs: {},
    saveWallet: async () => {},
    emit: (event) => logs.push(event),
  };
  return { ctx, logs, source };
}

const T = xdr.ScSpecTypeDef;
export const types = {
  address: T.scSpecTypeAddress(),
  bool: T.scSpecTypeBool(),
  i128: T.scSpecTypeI128(),
  string: T.scSpecTypeString(),
  u32: T.scSpecTypeU32(),
  u64: T.scSpecTypeU64(),
  bytes4: T.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 4 })),
  optionU32: T.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType: T.scSpecTypeU32() })),
  vecU32: T.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType: T.scSpecTypeU32() })),
};

/**
 * A minimal WASM binary holding only a contract spec section, so tests need no
 * Rust toolchain. Enough for reading the interface; it can't run on a network.
 */
export function wasmWithSpec(functions: Record<string, Record<string, xdr.ScSpecTypeDef>>): Buffer {
  const spec = Buffer.concat(
    Object.entries(functions).map(([name, inputs]) =>
      xdr.ScSpecEntry.scSpecEntryFunctionV0(
        new xdr.ScSpecFunctionV0({
          doc: "",
          name,
          inputs: Object.entries(inputs).map(([input, type]) => new xdr.ScSpecFunctionInputV0({ doc: "", name: input, type })),
          outputs: [],
        })
      ).toXDR()
    )
  );
  const sectionName = Buffer.from("contractspecv0");
  const body = Buffer.concat([leb128(sectionName.length), sectionName, spec]);
  return Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), Buffer.from([0]), leb128(body.length), body]);
}

function leb128(n: number): Buffer {
  const out: number[] = [];
  do {
    const byte = n & 0x7f;
    n >>>= 7;
    out.push(n ? byte | 0x80 : byte);
  } while (n);
  return Buffer.from(out);
}

export const upload = (wasm: Buffer) => ({ filename: "test.wasm", base64: wasm.toString("base64") });
