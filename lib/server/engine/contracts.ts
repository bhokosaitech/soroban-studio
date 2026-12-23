/**
 * Real Soroban deploy + invoke for the execution engine.
 */
import { randomBytes } from "crypto";
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  contract,
  hash,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import {
  CONSTRUCTOR,
  decodeWasm,
  encodeArgs,
  encodeUntypedArgs,
  readSpec,
  resolvePlaceholders,
  toJsonValue,
  type WasmValue,
} from "../../soroban/contract";
import type { WorkflowNode } from "../workflow-schema";
import type { LogLevel, RunContext } from "./types";

type Log = (level: LogLevel, message: string, txHash?: string) => void;

const POLL_MS = 2000;
const CONFIRM_TIMEOUT_MS = 75_000;

const logger =
  (node: WorkflowNode, ctx: RunContext): Log =>
  (level, message, txHash) =>
    ctx.emit({ nodeId: node.id, blockType: node.type, level, message, txHash });

/** A field's value, allowing a CSV row to override it. */
const field = (node: WorkflowNode, key: string, ctx: RunContext): unknown => ctx.currentRow?.[key] ?? node.data[key];

function placeholders(ctx: RunContext, value: unknown): unknown {
  return resolvePlaceholders(value, (token) => {
    if (token === "wallet") return ctx.currentAccount?.publicKey();
    const nodeId = token === "contractId" ? "_lastContract" : token.split(".")[0];
    return ctx.outputs[nodeId]?.contractId as string | undefined;
  });
}

/** Retries briefly: the RPC node can trail a just-funded account by a ledger or two. */
async function loadSource(ctx: RunContext, publicKey: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ctx.net.sorobanRpc.getAccount(publicKey);
    } catch (e) {
      if (attempt === 6) {
        throw new Error(`Could not load account ${publicKey} on ${ctx.net.id} — is it funded? (${(e as Error).message})`);
      }
      await sleep(POLL_MS);
    }
  }
}

async function simulate(ctx: RunContext, source: Keypair, op: xdr.Operation, stage: string, spec?: contract.Spec | null) {
  const account = await loadSource(ctx, source.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: ctx.net.passphrase })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const sim = await ctx.net.sorobanRpc.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${stage} simulation failed: ${explainSimulationError(sim.error, spec)}`);
  }
  if (rpc.Api.isSimulationRestore(sim)) {
    throw new Error(`${stage}: ledger entries are archived and must be restored first (\`stellar contract restore\`).`);
  }
  return { tx, sim };
}

/** Name the contract's own error (#n) and keep the message to one useful line. */
function explainSimulationError(error: string, spec?: contract.Spec | null): string {
  const first = error.split("\n")[0].trim();
  const code = /Error\(Contract, #(\d+)\)/.exec(error)?.[1];
  const match = code && spec?.errorCases().find((c) => c.value() === Number(code));
  return match ? `${first} — ${match.name().toString()}` : first;
}

async function submit(
  ctx: RunContext,
  log: Log,
  source: Keypair,
  { tx, sim }: Awaited<ReturnType<typeof simulate>>,
  stage: string
): Promise<{ txHash: string; returnValue?: xdr.ScVal }> {
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(source);

  let response = await ctx.net.sorobanRpc.sendTransaction(prepared);
  for (let i = 0; i < 3 && response.status === "TRY_AGAIN_LATER"; i++) {
    await sleep(POLL_MS);
    response = await ctx.net.sorobanRpc.sendTransaction(prepared);
  }
  if (response.status === "ERROR" || response.status === "TRY_AGAIN_LATER") {
    const reason = response.errorResult?.result().switch().name ?? response.status;
    throw new Error(`${stage} submission failed: ${reason}`);
  }

  const txHash = response.hash;
  log("network", `${stage} submitted — waiting for the ledger… ${ctx.net.explorerTx(txHash)}`, txHash);

  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await ctx.net.sorobanRpc.getTransaction(txHash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      ctx.outputs._last = { txHash, status: "succeeded" };
      return { txHash, returnValue: result.returnValue };
    }
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      ctx.outputs._last = { txHash, status: "failed" };
      throw new Error(`${stage} failed on-chain (${result.resultXdr.result().switch().name}): ${ctx.net.explorerTx(txHash)}`);
    }
    await sleep(POLL_MS);
  }
  throw new Error(`${stage} not confirmed yet — check ${ctx.net.explorerTx(txHash)} before retrying.`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function deployContract(node: WorkflowNode, ctx: RunContext, source: Keypair): Promise<void> {
  const log = logger(node, ctx);
  const wasm = decodeWasm(node.data.wasm);
  const filename = (node.data.wasm as WasmValue).filename ?? "contract.wasm";
  const spec = readSpec(wasm);
  const rawArgs = placeholders(ctx, field(node, "constructorArgs", ctx));

  // Encode before spending any fees, so a typo can't leave a half-done deploy.
  const hasConstructor = !!spec?.funcs().some((f) => f.name().toString() === CONSTRUCTOR);
  let constructorArgs: xdr.ScVal[] = [];
  if (spec && hasConstructor) constructorArgs = encodeArgs(spec, CONSTRUCTOR, rawArgs);
  else if (!spec) constructorArgs = encodeUntypedArgs(rawArgs);
  else if (Array.isArray(rawArgs) ? rawArgs.length : typeof rawArgs === "string" && !["", "[]"].includes(rawArgs.trim())) {
    throw new Error(`${filename} has no constructor — remove the constructor arguments.`);
  }

  const wasmHash = hash(wasm);
  const hashHex = wasmHash.toString("hex");
  const installed = await ctx.net.sorobanRpc.getContractWasmByHash(wasmHash).then(
    () => true,
    () => false
  );
  if (installed) {
    log("info", `WASM ${hashHex.slice(0, 8)}… is already on ${ctx.net.id} — skipping upload.`);
  } else {
    log("network", `Uploading ${filename} (${(wasm.length / 1024).toFixed(1)} KB) to ${ctx.net.id}…`);
    const op = Operation.uploadContractWasm({ wasm });
    await submit(ctx, log, source, await simulate(ctx, source, op, "Upload"), "Upload");
  }

  log("network", "Creating the contract instance…");
  const create = Operation.createCustomContract({
    address: new Address(source.publicKey()),
    wasmHash,
    constructorArgs,
    salt: randomBytes(32),
  });
  const { txHash, returnValue } = await submit(ctx, log, source, await simulate(ctx, source, create, "Deploy", spec), "Deploy");
  if (!returnValue) throw new Error(`Deploy succeeded but returned no contract ID — see ${ctx.net.explorerTx(txHash)}`);
  const contractId = Address.fromScVal(returnValue).toString();

  ctx.outputs[node.id] = { contractId, wasmHash: hashHex, txHash };
  ctx.outputs._lastContract = { contractId };
  log("success", `Contract deployed: ${contractId}`, txHash);
}

export async function invokeContract(node: WorkflowNode, ctx: RunContext, source: Keypair): Promise<void> {
  const log = logger(node, ctx);
  // A blank contract ID means "the one deployed earlier in this flow".
  const rawId = String(field(node, "contractId", ctx) ?? "").trim() || "{{contractId}}";
  const contractId = String(placeholders(ctx, rawId));
  const method = String(field(node, "method", ctx) ?? "").trim();
  if (!StrKey.isValidContract(contractId)) throw new Error(`"${contractId}" is not a valid contract ID (C…).`);
  if (!method) throw new Error("Invoke Contract: choose a function to call.");

  const wasm = await ctx.net.sorobanRpc.getContractWasmByContractId(contractId).catch(() => null);
  const spec = wasm ? readSpec(wasm) : null;
  if (spec && !spec.funcs().some((f) => f.name().toString() === method)) {
    const names = spec.funcs().map((f) => f.name().toString()).filter((n) => !n.startsWith("__"));
    throw new Error(`Contract has no function "${method}". Available: ${names.join(", ")}.`);
  }
  const rawArgs = placeholders(ctx, field(node, "args", ctx));
  const args = spec ? encodeArgs(spec, method, rawArgs) : encodeUntypedArgs(rawArgs);

  log("network", `Calling ${method}() on ${contractId.slice(0, 6)}…${contractId.slice(-4)}…`);
  const simulation = await simulate(ctx, source, new Contract(contractId).call(method, ...args), method, spec);
  const auth = simulation.sim.result?.auth ?? [];
  if (auth.some((a) => a.credentials().switch().name !== "sorobanCredentialsSourceAccount")) {
    throw new Error(`${method}() needs authorization from another account; only the workflow wallet can sign.`);
  }

  const readOnly = !auth.length && !simulation.sim.transactionData.build().resources().footprint().readWrite().length;
  let value = simulation.sim.result?.retval;
  let txHash: string | undefined;
  if (!readOnly) {
    const sent = await submit(ctx, log, source, simulation, method);
    value = sent.returnValue;
    txHash = sent.txHash;
  }

  const result = value ? toJsonValue(value) : null;
  ctx.outputs[node.id] = { contractId, result, txHash };
  log(
    "success",
    `${method}() ${readOnly ? "read (no transaction needed)" : "confirmed"}${result === null ? "" : ` → ${JSON.stringify(result)}`}`,
    txHash
  );
}
