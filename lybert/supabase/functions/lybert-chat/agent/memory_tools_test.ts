import { validateAgentPlan } from "./contracts.ts";
import { executeAgentPlan, type AgentToolRegistration } from "./executor.ts";
import { createTelegramMemorySearchTool } from "./memory_tools.ts";

function assertEquals(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const context = { userId: "model-context-user", requestId: "memory-test" };

function plan(input: Record<string, unknown>) {
  return {
    version: 1,
    summary: "Search saved memories",
    steps: [{
      id: "memory_1",
      tool: "memory.search",
      input,
      rationale: "Find relevant saved information",
    }],
  };
}

Deno.test("memory tool schema rejects caller-supplied chat_id and user_id", () => {
  const tool = createTelegramMemorySearchTool("trusted-chat-100", async () => []);
  for (const extra of [{ chat_id: "other-chat" }, { user_id: "other-user" }]) {
    const input = { query: "travel", ...extra };
    const result = validateAgentPlan(plan(input), [tool.definition]);
    assertEquals(result, { ok: false, reason: "invalid_tool_input" });
  }
});

Deno.test("memory search always uses the trusted chat identity captured by the server", async () => {
  let received: { chatId: string; query: string; limit: number } | null = null;
  const tool = createTelegramMemorySearchTool("  trusted-chat-100  ", async (chatId, query, limit) => {
    received = { chatId, query, limit };
    return [{ content: "Prefers concise explanations", category: "preference", importance: 5 }];
  });

  const result = await executeAgentPlan(plan({ query: "  concise answers  ", limit: 3 }), [tool], context);
  assertEquals(result.status, "completed");
  assertEquals(received, { chatId: "trusted-chat-100", query: "concise answers", limit: 3 });
  assertEquals(result.steps[0].status, "success");
  if (result.steps[0].status === "success") {
    assertEquals(result.steps[0].output, [{
      content: "Prefers concise explanations",
      category: "preference",
      importance: 5,
    }]);
  }
});

Deno.test("invalid identity is rejected when constructing the registry", () => {
  let threw = false;
  try {
    createTelegramMemorySearchTool("   ", async () => []);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("memory search clamps and sanitizes returned memory records", async () => {
  const tool: AgentToolRegistration = createTelegramMemorySearchTool("trusted-chat-100", async () => [
    { content: "  " },
    { content: "A".repeat(700), category: "unexpected", importance: 99 },
  ]);
  const result = await executeAgentPlan(plan({ query: "project" }), [tool], context);
  assertEquals(result.status, "completed");
  if (result.steps[0].status === "success") {
    const output = result.steps[0].output as Array<{ content: string; category: string; importance: number | null }>;
    assertEquals(output.length, 1);
    assertEquals(output[0].content.length, 500);
    assertEquals(output[0].category, "general");
    assertEquals(output[0].importance, 5);
  }
});
