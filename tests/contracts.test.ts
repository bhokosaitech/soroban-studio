import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Address, Keypair, SorobanDataBuilder, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  MAX_WASM_BYTES,
  argumentError,
  assertWasm,
  decodeWasm,
  describeSpec,
  encodeArgs,
  encodeUntypedArgs,
  readSpec,
  resolvePlaceholders,
  toJsonValue,
} from "@/lib/soroban/contract";
import { deployContract, invokeContract } from "@/lib/server/engine/contracts";
import { runContext, types, upload, wasmWithSpec } from "./helpers";

const account = Keypair.random().publicKey();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
const wasm = wasmWithSpec({
  __constructor: { admin: types.address },
  transfer: { to: types.address, amount: types.i128 },
  configure: { limit: types.u32, enabled: types.bool, tag: types.bytes4, note: types.optionU32, list: types.vecU32 },
});
const spec = readSpec(wasm)!;
const node = (type: string, data: Record<string, unknown>) => ({ id: "n", type, data });

test("reads functions and types from the uploaded WASM", () => {
  const { constructorParams, functions } = describeSpec(spec);
  assert.deepEqual(constructorParams, [{ name: "admin", type: "address", optional: false }]);
  assert.deepEqual(functions.map((f) => f.name), ["transfer", "configure"]);
  assert.deepEqual(functions[1].params.map((p) => p.type), ["u32", "bool", "bytes4", "option<u32>", "vec<u32>"]);
  assert.equal(functions[1].params[3].optional, true);
});

test("rejects uploads that are not usable WASM", () => {
  assert.throws(() => decodeWasm(undefined), /Upload a compiled contract/);
  assert.throws(() => decodeWasm(upload(Buffer.from("just some text"))), /not a WebAssembly binary/);
  assert.throws(() => assertWasm(Buffer.concat([wasm, Buffer.alloc(MAX_WASM_BYTES)])), /max 256 KB/);
});

test("encodes arguments given by name or by position", () => {
  const amount = "170141183460469231731687303715884105727"; // largest i128
  for (const raw of [{ to: account, amount }, [account, amount], JSON.stringify([account, amount])]) {
    assert.deepEqual(encodeArgs(spec, "transfer", raw).map(scValToNative), [account, BigInt(amount)]);
  }
  const values = encodeArgs(spec, "configure", { limit: "5", enabled: "false", tag: "0xdeadbeef", note: "", list: "[1,2]" });
  assert.deepEqual(
    values.map(toJsonValue),
    [5, false, "deadbeef", null, [1, 2]]
  );
});

test("explains invalid arguments", () => {
  assert.throws(() => encodeArgs(spec, "transfer", [account]), /Expected 2 argument\(s\) \(to, amount\), got 1/);
  assert.throws(() => encodeArgs(spec, "transfer", "{oops"), /valid JSON/);
  assert.match(argumentError(spec, "transfer", "to", "GNOPE")!, /valid G… or C… address/);
  assert.match(argumentError(spec, "transfer", "amount", "1.5")!, /whole number/);
  assert.match(argumentError(spec, "transfer", "amount", 2 ** 60)!, /put it in quotes/);
  assert.match(argumentError(spec, "configure", "limit", "-1")!, /whole number \(u32\)/);
  assert.match(argumentError(spec, "configure", "tag", "abcd")!, /exactly 4 bytes/);
  assert.equal(argumentError(spec, "transfer", "to", contractId), null);
});

test("encodes arguments when a contract has no readable interface", () => {
  const [address, amount] = encodeUntypedArgs(JSON.stringify([account, { type: "i128", value: "5" }]));
  assert.equal(Address.fromScVal(address).toString(), account);
  assert.equal(amount.switch().name, "scvI128");
  assert.deepEqual(encodeUntypedArgs(""), []);
  assert.throws(() => encodeUntypedArgs({ a: 1 }), /JSON array/);
});

test("fills placeholders and explains missing ones", () => {
  const values: Record<string, string> = { wallet: "G1", contractId: "C1", "node-1.contractId": "C2" };
  assert.deepEqual(resolvePlaceholders({ a: ["{{wallet}}"], b: "{{ node-1.contractId }}", c: "{{other}}" }, (t) => values[t]), {
    a: ["G1"],
    b: "C2",
    c: "{{other}}",
  });
  assert.throws(() => resolvePlaceholders("{{wallet}}", () => undefined), /needs a wallet block/);
  assert.throws(() => resolvePlaceholders("{{contractId}}", () => undefined), /needs a Deploy Contract step/);
});

/** A fake RPC node that accepts everything and returns `retval`. */
function fakeRpc(retval: xdr.ScVal, overrides: Record<string, unknown> = {}) {
  const sent: { operations: { type: string }[] }[] = [];
  const rpc = {
    getAccount: async (id: string) => new Account(id, "1"),
    getContractWasmByHash: async () => Promise.reject(new Error("not found")),
    getContractWasmByContractId: async () => wasm,
    simulateTransaction: async () => ({
      _parsed: true,
      id: "1",
      latestLedger: 1,
      events: [],
      minResourceFee: "100",
      transactionData: new SorobanDataBuilder(),
      result: { auth: [], retval },
    }),
    sendTransaction: async (tx: { operations: { type: string }[] }) => {
      sent.push(tx);
      return { status: "PENDING", hash: `hash${sent.length}` };
    },
    getTransaction: async () => ({ status: "SUCCESS", returnValue: retval }),
    ...overrides,
  };
  return { rpc, sent };
}

test("deploy uploads the WASM, creates the contract and shares its ID", async () => {
  const { rpc, sent } = fakeRpc(Address.fromString(contractId).toScVal());
  const { ctx, source } = runContext(rpc);
  await deployContract(node("deploy-contract", { wasm: upload(wasm), constructorArgs: { admin: "{{wallet}}" } }), ctx, source);
  assert.equal(sent.length, 2);
  assert.equal(ctx.outputs.n.contractId, contractId);
  assert.equal(ctx.outputs._lastContract.contractId, contractId);
});

test("deploy skips the upload when the WASM is already on the network", async () => {
  const { rpc, sent } = fakeRpc(Address.fromString(contractId).toScVal(), { getContractWasmByHash: async () => wasm });
  const { ctx, source } = runContext(rpc);
  await deployContract(node("deploy-contract", { wasm: upload(wasm), constructorArgs: { admin: account } }), ctx, source);
  assert.equal(sent.length, 1);
});

test("deploy checks arguments before spending any fees", async () => {
  const { rpc, sent } = fakeRpc(xdr.ScVal.scvVoid());
  const { ctx, source } = runContext(rpc);
  await assert.rejects(
    deployContract(node("deploy-contract", { wasm: upload(wasm), constructorArgs: { admin: "typo" } }), ctx, source),
    /Argument "admin" \(address\) must be a valid/
  );
  assert.equal(sent.length, 0);
});

test("a read-only call returns its result without sending a transaction", async () => {
  const { rpc, sent } = fakeRpc(nativeToScVal("42", { type: "i128" }));
  const { ctx, source } = runContext(rpc);
  ctx.outputs._lastContract = { contractId };
  await invokeContract(node("invoke-contract", { method: "transfer", args: [account, "1"] }), ctx, source);
  assert.equal(sent.length, 0);
  assert.deepEqual(ctx.outputs.n, { contractId, result: "42", txHash: undefined });
});

test("a call that writes to the ledger is signed and sent", async () => {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32) }));
  const { rpc, sent } = fakeRpc(xdr.ScVal.scvVoid());
  const simulate = rpc.simulateTransaction;
  rpc.simulateTransaction = async () => ({ ...(await simulate()), transactionData: new SorobanDataBuilder().setReadWrite([key]) });
  const { ctx, source } = runContext(rpc);
  await invokeContract(node("invoke-contract", { contractId, method: "transfer", args: [account, "1"] }), ctx, source);
  assert.equal(sent.length, 1);
  assert.equal(ctx.outputs.n.txHash, "hash1");
});

test("invoke rejects unknown functions, bad IDs and failed simulations", async () => {
  const { rpc, sent } = fakeRpc(xdr.ScVal.scvVoid(), { simulateTransaction: async () => ({ error: "HostError: boom\nlong trace" }) });
  const { ctx, source } = runContext(rpc);
  const call = (data: Record<string, unknown>) => invokeContract(node("invoke-contract", data), ctx, source);
  await assert.rejects(call({ contractId, method: "nope" }), /no function "nope"\. Available: transfer, configure/);
  await assert.rejects(call({ contractId: "CBAD", method: "transfer" }), /not a valid contract ID/);
  await assert.rejects(call({ contractId, method: "transfer", args: [account, "1"] }), /^Error: transfer simulation failed: HostError: boom$/);
  assert.equal(sent.length, 0);
});
