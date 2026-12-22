import { validateAgentPlan } from "./contracts.ts";
import { executeAgentPlan, type AgentToolRegistration } from "./executor.ts";
import { createSupabaseMemorySearchBackend, createTelegramMemorySearchTool } from "./memory_tools.ts";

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


Deno.test("Supabase memory backend scopes every query to the trusted chat ID", async () => {
  let requestedUrl = "";
  let authorization = "";
  const backend = createSupabaseMemorySearchBackend({
    supabaseUrl: "https://example.supabase.co/",
    serviceRoleKey: "test-service-role",
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("Authorization") || "";
      return Response.json([
        { content: "Project has a literal * marker", category: "project", importance: 4 },
        { content: "A different unrelated memory", category: "general", importance: 2 },
      ]);
    },
  });

  const rows = await backend("trusted-chat-777", "*", 5);
  const url = new URL(requestedUrl);
  assertEquals(url.pathname, "/rest/v1/telegram_memories");
  assertEquals(url.searchParams.get("chat_id"), "eq.trusted-chat-777");
  assertEquals(url.searchParams.get("limit"), "100");
  assertEquals(authorization, "Bearer test-service-role");
  assertEquals(rows.map((row) => row.content), ["Project has a literal * marker"]);
});

Deno.test("Supabase memory backend rejects bad credentials and hides database errors", async () => {
  let invalidConfigRejected = false;
  try {
    createSupabaseMemorySearchBackend({ supabaseUrl: "not-a-url", serviceRoleKey: "secret" });
  } catch {
    invalidConfigRejected = true;
  }
  assertEquals(invalidConfigRejected, true);

  const backend = createSupabaseMemorySearchBackend({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "test-service-role",
    fetcher: async () => new Response("sensitive database detail", { status: 500 }),
  });
  let message = "";
  try {
    await backend("trusted-chat-777", "memory", 5);
  } catch (error) {
    message = error instanceof Error ? error.message : "";
  }
  assertEquals(message, "Memory storage is temporarily unavailable.");
  assertEquals(message.includes("sensitive"), false);
});

Deno.test("Supabase memory backend finds Russian paraphrases and ranks closer matches first", async () => {
  const backend = createSupabaseMemorySearchBackend({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "test-service-role",
    fetcher: async () => Response.json([
      { content: "Проект пользователя — LYBERT AI", category: "project", importance: 4 },
      { content: "Предпочитает короткие и понятные ответы", category: "preference", importance: 1 },
    ]),
  });

  const rows = await backend("trusted-chat-777", "мои предпочтения по ответам", 5);
  assertEquals(rows.map((row) => row.content), [
    "Предпочитает короткие и понятные ответы",
  ]);

  const semanticRows = await backend("trusted-chat-777", "как мне удобнее получать ответы", 5);
  assertEquals(semanticRows.map((row) => row.content), [
    "Предпочитает короткие и понятные ответы",
  ]);
});
