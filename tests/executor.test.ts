import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { executeWorkflow, type ExecuteCallbacks } from "@/lib/server/engine/executor";
import type { RunLogEvent } from "@/lib/server/engine/types";
import type { Workflow } from "@/lib/workflow";
import { workflow } from "./helpers";

/** Run a workflow built only from blocks that need no network. */
async function run(wf: Workflow, callbacks: Partial<ExecuteCallbacks> = {}) {
  const logs: RunLogEvent[] = [];
  const saved: string[] = [];
  const status = await executeWorkflow(wf, {
    emit: (event) => logs.push(event),
    saveWallet: async (kp) => void saved.push(kp.secret()),
    ...callbacks,
  });
  const messages = (id: string) => logs.filter((l) => l.nodeId === id).map((l) => l.message);
  return { status, logs, saved, messages };
}

const condition = (left: string, op: string, value: string) => ({ subject: "custom", customLeft: left, op, value });

test("a condition runs only the matching branch", async () => {
  for (const [left, taken, skipped] of [["10", "yes", "no"], ["1", "no", "yes"]]) {
    const { status, messages } = await run(
      workflow(
        [["t", "trigger-manual"], ["c", "condition", condition(left, "gte", "5")], ["yes", "on-success", { message: "ran" }], ["no", "on-success", { message: "ran" }]],
        [["t", "c"], ["c", "yes", "true"], ["c", "no", "false"]]
      )
    );
    assert.equal(status, "succeeded");
    assert.deepEqual(messages(taken), ["ran"]);
    assert.match(messages(skipped)[0], /branch not taken/);
  }
});

test("conditions compare numbers as numbers and refuse to order text", async () => {
  const result = async (left: string, op: string, right: string) =>
    (await run(workflow([["c", "condition", condition(left, op, right)]]))).messages("c")[0].endsWith("pass");
  assert.equal(await result("10", "gt", "9"), true);
  assert.equal(await result("5", "eq", "5.0"), true);
  assert.equal(await result("a", "neq", "b"), true);
  assert.equal(await result("b", "gt", "a"), false);
});

test("a failed step stops the run and triggers the error handler", async () => {
  const { status, messages } = await run(
    workflow(
      [["t", "trigger-manual"], ["p", "send-payment"], ["ok", "on-success", { message: "ok" }], ["err", "on-error", { message: "handled" }]],
      [["t", "p"], ["p", "ok"], ["p", "err"]]
    )
  );
  assert.equal(status, "failed");
  assert.match(messages("p")[0], /No wallet in scope/);
  assert.deepEqual(messages("ok"), []);
  assert.deepEqual(messages("err"), ["handled"]);
});

test("a loop repeats the next block, then continues", async () => {
  const { status, messages } = await run(
    workflow(
      [["l", "loop-batch", { mode: "list", items: ["a", "b"] }], ["body", "on-success", { message: "{{index}}:{{item}}" }], ["end", "on-success", { message: "end" }]],
      [["l", "body"], ["body", "end"]]
    )
  );
  assert.equal(status, "succeeded");
  assert.deepEqual(messages("body"), ["0:a", "1:b"]);
  assert.deepEqual(messages("end"), ["end"]);
});

test("a loop stops at the first failure only when told to", async () => {
  const wf = (continueOnError: boolean) =>
    workflow([["l", "loop-batch", { mode: "count", count: 3, continueOnError }], ["p", "send-payment"]], [["l", "p"]]);
  const keepGoing = await run(wf(true));
  assert.equal(keepGoing.status, "succeeded");
  assert.equal(keepGoing.messages("p").length, 3);
  const stop = await run(wf(false));
  assert.equal(stop.status, "failed");
  assert.equal(stop.messages("p").length, 1);
});

test("a CSV import runs the following blocks once per row", async () => {
  const { status, messages } = await run(
    workflow(
      [["csv", "csv-import", { rows: [{ note: "one" }, { note: "two" }], mappings: { message: "note" } }], ["s", "on-success", { message: "default" }]],
      [["csv", "s"]]
    )
  );
  assert.equal(status, "succeeded");
  assert.deepEqual(messages("s"), ["one", "two"]);
});

test("private keys never reach the run log", async () => {
  const external = Keypair.random();
  const vault = Keypair.random();
  const { status, logs, saved } = await run(
    workflow(
      [["new", "create-wallet", { fund: false }], ["ext", "connect-wallet"], ["use", "use-wallet", { publicKey: vault.publicKey() }], ["r", "receive-payment"]],
      [["new", "ext"], ["ext", "use"], ["use", "r"]]
    ),
    { nodeSecrets: { ext: external.secret() }, signers: { [vault.publicKey()]: vault.secret() } }
  );
  assert.equal(status, "succeeded");
  assert.equal(saved.length, 1);
  const output = JSON.stringify(logs);
  for (const secret of [external.secret(), vault.secret(), saved[0]]) assert.ok(!output.includes(secret));
  assert.ok(output.includes(external.publicKey()));
});

test("an invalid private key fails without being echoed", async () => {
  const { status, logs } = await run(workflow([["w", "connect-wallet"]]), { nodeSecrets: { w: "not-a-key" } });
  assert.equal(status, "failed");
  assert.ok(!JSON.stringify(logs).includes("not-a-key"));
});

test("mainnet runs warn before anything executes", async () => {
  const { logs } = await run(workflow([["t", "trigger-manual"]], [], "mainnet"));
  assert.match(logs[1].message, /MAINNET/);
  assert.equal(logs[2].nodeId, "t");
});
