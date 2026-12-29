import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";
import { Keypair } from "@stellar/stellar-sdk";
import { BLOCK_CATALOG } from "@/lib/blocks/catalog";
import { generateJavaScript } from "@/lib/codegen/javascript";
import { getHandler } from "@/lib/server/engine/handlers";
import type { Workflow } from "@/lib/workflow";
import { types, upload, wasmWithSpec, workflow } from "./helpers";

const account = Keypair.random().publicKey();

/** Syntax errors and duplicate declarations in the exported script. */
function problems(wf: Workflow): string[] {
  const name = "export.ts";
  const source = ts.createSourceFile(name, generateJavaScript(wf), ts.ScriptTarget.ES2022, true);
  const host: ts.CompilerHost = {
    ...ts.createCompilerHost({}),
    getSourceFile: (file) => (file === name ? source : undefined),
  };
  const program = ts.createProgram([name], { noLib: true, noResolve: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }, host);
  const REDECLARED = 2451;
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source).filter((d) => d.code === REDECLARED)].map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, "\n")
  );
}

test("every block in the catalog has a handler and exports valid code", () => {
  for (const { type } of BLOCK_CATALOG) {
    // The executor runs loops itself.
    if (type !== "loop-batch") assert.ok(getHandler(type), `no handler for ${type}`);
    assert.deepEqual(problems(workflow([["a", type]])), [], type);
  }
});

test("several transactions in one workflow export valid code", () => {
  const payment = { destination: account, amount: "1", asset: "XLM" };
  assert.deepEqual(
    problems(
      workflow(
        [["w", "create-wallet"], ["w2", "create-wallet"], ["p1", "send-payment", payment], ["p2", "send-payment", payment], ["m", "multisig-wallet"], ["s1", "swap-asset"], ["s2", "swap-asset"]],
        [["w", "w2"], ["w2", "p1"], ["p1", "p2"], ["p2", "m"], ["m", "s1"], ["s1", "s2"]]
      )
    ),
    []
  );
});

test("exports a typed deploy followed by an invoke", () => {
  const wasm = wasmWithSpec({ __constructor: { admin: types.address }, mint: { to: types.address, amount: types.i128 } });
  const wf = workflow(
    [["w", "create-wallet"], ["d", "deploy-contract", { wasm: upload(wasm), constructorArgs: { admin: "{{wallet}}" } }], ["i", "invoke-contract", { method: "mint", args: { to: account, amount: "5" } }]],
    [["w", "d"], ["d", "i"]]
  );
  const code = generateJavaScript(wf);
  assert.deepEqual(problems(wf), []);
  assert.ok(code.includes(`funcArgsToScVals("__constructor", { "admin": account.publicKey() })`));
  assert.ok(code.includes("const id = lastContractId;"));
  assert.ok(code.includes(`{ "to": "${account}", "amount": "5" }`));
});

test("exports target the selected network", () => {
  const code = generateJavaScript(workflow([["w", "create-wallet", { fund: true }]], [], "mainnet"));
  assert.ok(code.includes("Public Global Stellar Network ; September 2015"));
  assert.ok(!code.includes("friendbot"));
  assert.ok(!code.includes("${net.label}"));
});
