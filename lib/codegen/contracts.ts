/**
 * JavaScript export for the contract blocks: a runnable upload → deploy →
 * invoke sequence using the same argument rules as the execution engine.
 */
import type { NetworkConfig } from "@/lib/soroban/config";
import type { contract } from "@stellar/stellar-sdk";
import { CONSTRUCTOR, decodeWasm, readSpec, toNative, type WasmValue } from "@/lib/soroban/contract";
import { executionOrder, type Workflow, type WorkflowNode } from "@/lib/workflow";

const deploys = (wf: Workflow) => wf.nodes.some((n) => n.type === "deploy-contract");
const invokes = (wf: Workflow) => wf.nodes.some((n) => n.type === "invoke-contract");
const usesContracts = (wf: Workflow) => deploys(wf) || invokes(wf);
const idVar = (nodeId: string) => `contractId_${nodeId.replace(/\W/g, "_")}`;

/** Extra names to add to the generated `@stellar/stellar-sdk` import. */
export function contractImports(wf: Workflow): string {
  if (!usesContracts(wf)) return "";
  const names = ["rpc", "contract", "BASE_FEE"];
  if (deploys(wf)) names.push("Address", "hash");
  if (invokes(wf)) names.push("Contract", "scValToNative");
  return names.map((n) => `\n  ${n},`).join("");
}

export function contractNodeImports(wf: Workflow): string {
  return deploys(wf) ? `import { readFile } from "node:fs/promises";\nimport { randomBytes } from "node:crypto";\n` : "";
}

export function contractPrelude(wf: Workflow, net: NetworkConfig): string {
  if (!usesContracts(wf)) return "";
  return `const soroban = new rpc.Server("${net.sorobanRpcUrl}");

/** Simulate, sign, send and wait for one Soroban operation. */
async function submit(signer: Keypair, operation: ReturnType<typeof Operation.uploadContractWasm>) {
  // The RPC node can trail a just-funded account by a few seconds.
  let source = await soroban.getAccount(signer.publicKey()).catch(() => null);
  for (let i = 0; !source && i < 5; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    source = await soroban.getAccount(signer.publicKey()).catch(() => null);
  }
  if (!source) throw new Error(\`Account \${signer.publicKey()} not found — is it funded?\`);
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(operation)
    .setTimeout(60)
    .build();
  const prepared = await soroban.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await soroban.sendTransaction(prepared);
  if (sent.status !== "PENDING") throw new Error(\`Submission failed: \${sent.status}\`);
  const result = await soroban.pollTransaction(sent.hash, { attempts: 40 });
  if (result.status !== "SUCCESS") throw new Error(\`Transaction \${sent.hash}: \${result.status}\`);
  return result;
}
`;
}

export function contractSetup(wf: Workflow): string {
  if (!deploys(wf)) return "";
  const ids = wf.nodes.filter((n) => n.type === "deploy-contract").map((n) => idVar(n.id));
  return `  let lastContractId = "";\n${ids.map((v) => `  let ${v} = "";\n`).join("")}\n`;
}

/** Source code for a value, turning {{placeholders}} into the matching variables. */
function literal(value: unknown): string {
  if (value instanceof Uint8Array) return `Buffer.from("${Buffer.from(value).toString("hex")}", "hex")`;
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  if (value && typeof value === "object") {
    return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${literal(v)}`).join(", ")} }`;
  }
  if (typeof value === "string") {
    const token = /^\{\{\s*(wallet|contractId|csv\.\w+|[\w-]+\.contractId)\s*\}\}$/.exec(value)?.[1];
    if (token === "wallet") return "account.publicKey()";
    if (token === "contractId") return "lastContractId";
    if (token?.startsWith("csv.")) return token;
    if (token) return idVar(token.split(".")[0]);
  }
  return JSON.stringify(value ?? null);
}

/** Parse free-form JSON arguments; anything else is returned untouched. */
function parsed(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return raw.trim() ? JSON.parse(raw) : undefined;
  } catch {
    return raw;
  }
}

/** Arguments keyed by name, converted to their declared types where known now. */
function namedArgs(spec: contract.Spec, fnName: string, raw: unknown): Record<string, unknown> {
  const inputs = spec.getFunc(fnName).inputs();
  const given = (raw ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    inputs.map((input, i) => {
      const name = input.name().toString();
      let value = Array.isArray(raw) ? raw[i] : given[name];
      // A placeholder is only known at run time; keep it (inside its JSON, if any).
      if (JSON.stringify(value ?? null).includes("{{")) return [name, parsed(value)];
      try {
        value = toNative(value, input.type());
      } catch (e) {
        throw new Error(`Argument "${name}" ${(e as Error).message}.`);
      }
      return [name, value];
    })
  );
}

/** The spec of the upload behind an invoke block, when it targets a contract deployed here. */
function localSpec(node: WorkflowNode, wf: Workflow): contract.Spec | null {
  const rawId = String(node.data.contractId ?? "").trim();
  const token = /^\{\{\s*([\w-]+)\.contractId\s*\}\}$/.exec(rawId)?.[1];
  const usesLast = !rawId || /^\{\{\s*contractId\s*\}\}$/.test(rawId);
  const order = executionOrder(wf);
  const before = order.slice(0, order.findIndex((n) => n.id === node.id));
  const source = token
    ? wf.nodes.find((n) => n.id === token)
    : usesLast
      ? before.reverse().find((n) => n.type === "deploy-contract")
      : undefined;
  try {
    return source ? readSpec(decodeWasm(source.data.wasm)) : null;
  } catch {
    return null;
  }
}

export function contractSnippet(node: WorkflowNode, wf: Workflow): string | null {
  if (node.type === "deploy-contract") return deploySnippet(node);
  if (node.type === "invoke-contract") return invokeSnippet(node, wf);
  return null;
}

function deploySnippet(node: WorkflowNode): string {
  const filename = (node.data.wasm as WasmValue | undefined)?.filename ?? "contract.wasm";
  const raw = parsed(node.data.constructorArgs);
  let argsCode = "[]";
  let note = "";
  try {
    const spec = readSpec(decodeWasm(node.data.wasm));
    const ctor = spec?.funcs().find((f) => f.name().toString() === CONSTRUCTOR);
    if (spec && ctor) {
      const args = literal(namedArgs(spec, CONSTRUCTOR, raw));
      argsCode = `contract.Spec.fromWasm(wasm).funcArgsToScVals("${CONSTRUCTOR}", ${args})`;
    }
  } catch (e) {
    note = `  // TODO: ${(e as Error).message}\n`;
  }

  return `${note}  {
    const wasm = await readFile(${JSON.stringify(`./${filename}`)});
    await submit(account, Operation.uploadContractWasm({ wasm }));
    const deployed = await submit(account, Operation.createCustomContract({
      address: new Address(account.publicKey()),
      wasmHash: hash(wasm),
      constructorArgs: ${argsCode},
      salt: randomBytes(32),
    }));
    lastContractId = ${idVar(node.id)} = Address.fromScVal(deployed.returnValue!).toString();
    console.log("Contract deployed:", lastContractId);
  }`;
}

function invokeSnippet(node: WorkflowNode, wf: Workflow): string {
  const rawId = String(node.data.contractId ?? "").trim();
  const id = !rawId ? (deploys(wf) ? "lastContractId" : `"<contract id>"`) : literal(rawId);
  const method = JSON.stringify(String(node.data.method ?? "method"));
  const raw = parsed(node.data.args);
  const fnName = String(node.data.method ?? "");
  const known = localSpec(node, wf);
  let note = "";
  let argsCode = "";
  if (known?.funcs().some((f) => f.name().toString() === fnName)) {
    try {
      argsCode = literal(namedArgs(known, fnName, raw));
    } catch (e) {
      note = `  // TODO: ${(e as Error).message}\n`;
    }
  }
  if (!argsCode) {
    argsCode = Array.isArray(raw)
      ? `Object.fromEntries(
      spec.getFunc(${method}).inputs().map((input, i) => [input.name().toString(), ${literal(raw)}[i]])
    )`
      : literal(raw ?? {});
  }

  return `${note}  {
    const id = ${id};
    const spec = contract.Spec.fromWasm(await soroban.getContractWasmByContractId(id));
    const args = spec.funcArgsToScVals(${method}, ${argsCode});
    const called = await submit(account, new Contract(id).call(${method}, ...args));
    console.log(${method}, "→", called.returnValue && scValToNative(called.returnValue));
  }`;
}
