import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deserializeWorkflow,
  executionOrder,
  extractNodeSecrets,
  getDownstreamNodeIds,
  resolveLoopItems,
  toFlow,
  toWorkflow,
  validateWorkflow,
} from "@/lib/workflow";
import { applyLoopVars, resolveLoopItems as serverLoopItems } from "@/lib/server/engine/loop";
import { executionOrder as serverOrder } from "@/lib/server/workflow-schema";
import { workflow } from "./helpers";

const ids = (nodes: { id: string }[]) => nodes.map((n) => n.id);

test("orders blocks by their connections, on the client and the server", () => {
  const wf = workflow(
    [["d", "on-success"], ["b", "delay"], ["c", "delay"], ["a", "trigger-manual"]],
    [["a", "b"], ["a", "c"], ["b", "d"], ["c", "d"]]
  );
  assert.deepEqual(ids(executionOrder(wf)), ["a", "b", "c", "d"]);
  assert.deepEqual(ids(serverOrder(wf)), ["a", "b", "c", "d"]);
});

test("keeps every block when the graph has a cycle", () => {
  const wf = workflow([["a", "trigger-manual"], ["b", "delay"], ["c", "delay"]], [["b", "c"], ["c", "b"]]);
  assert.deepEqual(ids(executionOrder(wf)).sort(), ["a", "b", "c"]);
  assert.deepEqual([...getDownstreamNodeIds(wf, "b")].sort(), ["b", "c"]);
});

test("a workflow survives the trip through the editor and JSON", () => {
  const wf = workflow([["a", "trigger-manual"], ["b", "condition", { op: "gte" }], ["c", "on-success"]], [["a", "b"], ["b", "c", "true"]]);
  const { nodes, edges } = toFlow(wf);
  const saved = JSON.parse(JSON.stringify(toWorkflow(nodes, edges, wf.meta)));
  assert.deepEqual(JSON.parse(JSON.stringify(deserializeWorkflow(saved))), JSON.parse(JSON.stringify(wf)));
});

test("rejects malformed imports", () => {
  assert.throws(() => deserializeWorkflow("nope"), /expected a JSON object/);
  assert.throws(() => deserializeWorkflow({ nodes: [], edges: [] }), /Missing meta\.name/);
  assert.throws(() => deserializeWorkflow(workflow([["a", "made-up"]])), /Unknown block type "made-up"/);
  assert.throws(() => deserializeWorkflow(workflow([["a", "delay"]], [["a", "ghost"]])), /doesn't exist/);
});

test("an unrecognised network falls back to testnet, never mainnet", () => {
  const raw = { ...workflow([]), meta: { name: "x", network: "MAINNET" } };
  assert.equal(deserializeWorkflow(raw).meta.network, "testnet");
});

test("removes typed private keys without touching the original", () => {
  const wf = workflow([["w", "connect-wallet", { secretKey: "S-SECRET", publicKey: "G-PUBLIC" }]]);
  const { workflow: safe, nodeSecrets } = extractNodeSecrets(wf);
  assert.deepEqual(nodeSecrets, { w: "S-SECRET" });
  assert.deepEqual(safe.nodes[0].data, { publicKey: "G-PUBLIC" });
  assert.ok(!JSON.stringify(safe).includes("S-SECRET"));
  assert.equal(wf.nodes[0].data.secretKey, "S-SECRET");
});

test("validation reports what is missing", () => {
  assert.deepEqual(validateWorkflow(workflow([])), ["Workflow has no blocks."]);
  assert.ok(validateWorkflow(workflow([["a", "delay"]])).includes("Workflow needs a trigger block to start."));

  const invoke = workflow([["a", "trigger-manual"], ["d", "deploy-contract"], ["i", "invoke-contract"]], [["a", "i"]]);
  const needsId = (p: string) => p.includes("needs a Contract ID");
  assert.ok(validateWorkflow(invoke).some(needsId));
  invoke.edges.push({ id: "d-i", source: "d", target: "i" });
  assert.ok(!validateWorkflow(invoke).some(needsId));
});

test("loop items match on the client and the server", () => {
  const cases: [Record<string, unknown>, string[]][] = [
    [{ mode: "count", count: 3 }, ["1", "2", "3"]],
    [{ mode: "count", count: -5 }, []],
    [{ mode: "list", items: [" a ", "", "b"] }, ["a", "b"]],
    [{ mode: "list", items: "a, b\nc" }, ["a", "b", "c"]],
    [{ mode: "list", items: "[1, 2]" }, ["1", "2"]],
  ];
  for (const [data, expected] of cases) {
    assert.deepEqual(resolveLoopItems(data), expected);
    assert.deepEqual(serverLoopItems(data), expected);
  }
  assert.equal(serverLoopItems({ mode: "count", count: 10_000 }).length, 200);
});

test("loop variables are filled in nested fields", () => {
  assert.deepEqual(applyLoopVars({ to: "{{item}}", args: ["{{ index }}", { memo: "#{{index}}" }], n: 5 }, { item: "GABC", index: 2 }), {
    to: "GABC",
    args: ["2", { memo: "#2" }],
    n: 5,
  });
});
