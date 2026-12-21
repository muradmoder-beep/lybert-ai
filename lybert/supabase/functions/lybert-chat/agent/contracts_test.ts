import { requiresApproval, validateAgentPlan, type AgentToolDefinition } from "./contracts.ts";

function assertEquals(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const tools: AgentToolDefinition[] = [
  { name: "memory.search", description: "Search own memory", risk: "read", inputSchema: {}, timeoutMs: 3000, maxOutputChars: 2000 },
  { name: "demo.preview", description: "Simulate an action", risk: "simulated", inputSchema: {}, timeoutMs: 3000, maxOutputChars: 2000 },
  { name: "message.send", description: "Send a message", risk: "write", inputSchema: {}, timeoutMs: 5000, maxOutputChars: 1000 },
];

const validPlan = {
  version: 1,
  summary: "Find the saved preference",
  steps: [{ id: "step_1", tool: "memory.search", input: { query: "preference" }, rationale: "Search saved memories" }],
};

Deno.test("accepts a bounded plan using an allowlisted tool", () => {
  const result = validateAgentPlan(validPlan, tools);
  assertEquals(result.ok, true);
});

Deno.test("rejects unknown tools", () => {
  const result = validateAgentPlan({
    ...validPlan,
    steps: [{ ...validPlan.steps[0], tool: "system.shell" }],
  }, tools);
  assertEquals(result, { ok: false, reason: "unknown_tool" });
});

Deno.test("rejects duplicate step IDs", () => {
  const result = validateAgentPlan({
    ...validPlan,
    steps: [validPlan.steps[0], { ...validPlan.steps[0], tool: "demo.preview" }],
  }, tools);
  assertEquals(result, { ok: false, reason: "invalid_step_id" });
});

Deno.test("rejects plans with too many steps", () => {
  const result = validateAgentPlan({
    ...validPlan,
    steps: Array.from({ length: 5 }, (_, i) => ({ ...validPlan.steps[0], id: `step_${i}` })),
  }, tools);
  assertEquals(result, { ok: false, reason: "invalid_step_count" });
});

Deno.test("rejects non-JSON values", () => {
  const result = validateAgentPlan({
    ...validPlan,
    steps: [{ ...validPlan.steps[0], input: { value: Number.POSITIVE_INFINITY } }],
  }, tools);
  assertEquals(result, { ok: false, reason: "invalid_tool_input" });
});

Deno.test("requires explicit approval for write tools only", () => {
  assertEquals(requiresApproval(tools[0]), false);
  assertEquals(requiresApproval(tools[1]), false);
  assertEquals(requiresApproval(tools[2]), true);
});
