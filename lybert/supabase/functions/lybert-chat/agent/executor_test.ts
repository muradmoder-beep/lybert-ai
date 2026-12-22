import { executeAgentPlan, makeReadOnlyTool, type AgentToolRegistration } from "./executor.ts";
import type { JsonValue } from "./contracts.ts";

function assertEquals(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const context = { userId: "user-1", requestId: "request-1" };
const plan = {
  version: 1,
  summary: "Look up a saved preference",
  steps: [{ id: "s1", tool: "memory.search", input: { query: "coffee" }, rationale: "Search the user's own memories" }],
};

Deno.test("executes a server-registered read-only handler", async () => {
  let called = false;
  const registry = [makeReadOnlyTool("memory.search", "Search own memories", async (input) => {
    called = input.query === "coffee";
    return [{ content: "Likes coffee" }] as unknown as JsonValue;
  })];
  const result = await executeAgentPlan(plan, registry, context);
  assertEquals(called, true);
  assertEquals(result.status, "completed");
  assertEquals(result.steps[0].status, "success");
});

Deno.test("does not execute write-capable tools without approval", async () => {
  let called = false;
  const registry: AgentToolRegistration[] = [{
    definition: { name: "message.send", description: "Send", risk: "write", inputSchema: {}, timeoutMs: 1000, maxOutputChars: 1000 },
    handler: async () => { called = true; return "sent"; },
  }];
  const writePlan = { ...plan, steps: [{ ...plan.steps[0], tool: "message.send" }] };
  const result = await executeAgentPlan(writePlan, registry, context);
  assertEquals(called, false);
  assertEquals(result.status, "awaiting_approval");
});

Deno.test("does not execute a tool absent from the server registry", async () => {
  const result = await executeAgentPlan(plan, [], context);
  assertEquals(result.status, "failed");
  assertEquals(result.steps[0].status, "error");
});

Deno.test("stops after a tool failure and returns a safe error", async () => {
  const registry = [makeReadOnlyTool("memory.search", "Search", async () => { throw new Error("secret internal detail"); })];
  const result = await executeAgentPlan(plan, registry, context);
  assertEquals(result.status, "failed");
  assertEquals(result.steps[0].status, "error");
  assertEquals((result.steps[0] as { message: string }).message, "Инструмент завершился с ошибкой.");
});

Deno.test("enforces tool timeout", async () => {
  const registry = [makeReadOnlyTool("memory.search", "Search", async () =>
    await new Promise<JsonValue>((resolve) => setTimeout(() => resolve("late"), 30)), { timeoutMs: 5 })];
  const result = await executeAgentPlan(plan, registry, context);
  assertEquals(result.steps[0].status, "error");
  assertEquals((result.steps[0] as { code: string }).code, "timeout");
});

Deno.test("stops when execution is cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  const registry = [makeReadOnlyTool("memory.search", "Search", async () => "should not run")];
  const result = await executeAgentPlan(plan, registry, { ...context, signal: controller.signal });
  assertEquals(result.steps[0].status, "error");
  assertEquals((result.steps[0] as { code: string }).code, "execution_limit");
});


Deno.test("retries a timed-out read-only tool once and then completes", async () => {
  let calls = 0;
  const registry = [makeReadOnlyTool("memory.search", "Search", async () => {
    calls++;
    if (calls === 1) return await new Promise<JsonValue>((resolve) => setTimeout(() => resolve("late"), 30));
    return [{ content: "Recovered result" }] as unknown as JsonValue;
  }, { timeoutMs: 8 })];
  const result = await executeAgentPlan(plan, registry, context);
  assertEquals(calls, 2);
  assertEquals(result.status, "completed");
  assertEquals(result.steps[0].status, "success");
});

Deno.test("never retries a write-capable tool", async () => {
  let calls = 0;
  const registry: AgentToolRegistration[] = [{
    definition: { name: "message.send", description: "Send", risk: "write", inputSchema: {}, timeoutMs: 5, maxOutputChars: 1000 },
    handler: async () => {
      calls++;
      return await new Promise<JsonValue>((resolve) => setTimeout(() => resolve("late"), 30));
    },
  }];
  const writePlan = { ...plan, steps: [{ ...plan.steps[0], tool: "message.send" }] };
  const result = await executeAgentPlan(writePlan, registry, context);
  assertEquals(calls, 0);
  assertEquals(result.status, "awaiting_approval");
});
