import { createTelegramMemorySearchTool } from "./memory_tools.ts";
import { createWebFetchTool } from "./web_search.ts";
import { runAgentTask, planAgentTask } from "./planner.ts";

function assertEquals(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

Deno.test("planner chooses a registered tool and executes only its server handler", async () => {
  let searchedChat = "";
  let seenPrompt = "";
  const memory = createTelegramMemorySearchTool("trusted-chat-900", async (chatId, query) => {
    searchedChat = chatId;
    return [{ content: `Saved note matching ${query}`, category: "general", importance: 3 }];
  });

  const result = await runAgentTask(
    "Find my saved note about the weekend",
    [memory],
    { userId: "trusted-chat-900", requestId: "planner-test" },
    async (prompt) => {
      seenPrompt = prompt;
      return JSON.stringify({
        version: 1,
        summary: "Search the user's saved memories",
        steps: [{
          id: "step_1",
          tool: "memory.search",
          input: { query: "weekend", limit: 3 },
          rationale: "The user asked for a saved note",
        }],
      });
    },
  );

  assertEquals(result.status, "executed");
  assertEquals(searchedChat, "trusted-chat-900");
  assertEquals(seenPrompt.includes("memory.search"), true);
  if (result.status === "executed") {
    assertEquals(result.execution.status, "completed");
    assertEquals(result.execution.steps[0].status, "success");
  }
});

Deno.test("planner rejects a model-invented tool before any handler can run", async () => {
  let handlerCalled = false;
  const memory = createTelegramMemorySearchTool("trusted-chat-900", async () => {
    handlerCalled = true;
    return [];
  });
  const result = await runAgentTask(
    "Read my memory",
    [memory],
    { userId: "trusted-chat-900", requestId: "planner-test" },
    async () => JSON.stringify({
      version: 1,
      summary: "Run an invented command",
      steps: [{
        id: "step_1",
        tool: "system.shell",
        input: { command: "cat secrets" },
        rationale: "Try a tool not in the registry",
      }],
    }),
  );
  assertEquals(result.status, "rejected");
  assertEquals(handlerCalled, false);
});

Deno.test("planner rejects model attempts to select another user's identity", async () => {
  const memory = createTelegramMemorySearchTool("trusted-chat-900", async () => []);
  const result = await planAgentTask(
    "Search memory",
    [memory.definition],
    async () => JSON.stringify({
      version: 1,
      summary: "Search another user's memory",
      steps: [{
        id: "step_1",
        tool: "memory.search",
        input: { query: "notes", chat_id: "attacker-chat" },
        rationale: "Attempt to override identity",
      }],
    }),
  );
  assertEquals(result, { ok: false, reason: "invalid_tool_input" });
});

Deno.test("planner rejects malformed JSON, oversized tasks, and provider failures", async () => {
  const memory = createTelegramMemorySearchTool("trusted-chat-900", async () => []);
  const tools = [memory.definition];
  assertEquals(await planAgentTask("task", tools, async () => "not json"), {
    ok: false,
    reason: "invalid_planner_json",
  });
  assertEquals(await planAgentTask(" ".repeat(4_001), tools, async () => "{}"), {
    ok: false,
    reason: "invalid_task",
  });
  assertEquals(await planAgentTask("task", tools, async () => {
    throw new Error("provider internals must not leak");
  }), {
    ok: false,
    reason: "planner_unavailable",
  });
});


Deno.test("explicit public page reading routes directly to web.fetch, not memory search", async () => {
  let fetchedUrl = "";
  let plannerCalled = false;
  const webFetch = createWebFetchTool(async (input, init) => {
    fetchedUrl = String(input);
    return new Response("<html><head><title>Example</title></head><body><h1>Example Domain</h1><p>This domain is for illustrative examples.</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const result = await runAgentTask(
    "Прочитай страницу https://example.com и кратко расскажи, что на ней находится.",
    [webFetch],
    { userId: "trusted-chat-900", requestId: "url-fetch-routing-test" },
    async () => {
      plannerCalled = true;
      throw new Error("The model planner should not be needed for explicit URL reading.");
    },
  );

  assertEquals(plannerCalled, false);
  assertEquals(fetchedUrl, "https://example.com/");
  assertEquals(result.status, "executed");
  if (result.status === "executed") {
    assertEquals(result.plan.steps[0].tool, "web.fetch");
    assertEquals(result.execution.status, "completed");
    assertEquals(result.execution.steps[0].status, "success");
    const output = result.execution.steps[0];
    if (output.status === "success") {
      assertEquals(JSON.stringify(output.output).includes("Example Domain"), true);
    }
  }
});


Deno.test("planner repairs one malformed or schema-invalid plan", async () => {
  const memory = createTelegramMemorySearchTool("trusted-chat-900", async () => [{ content: "Saved note" }]);
  let calls = 0;
  const result = await planAgentTask("Find my note", [memory.definition], async () => {
    calls++;
    return calls === 1 ? "{broken json" : JSON.stringify({
      version: 1,
      summary: "Find the saved note",
      steps: [{ id: "step_1", tool: "memory.search", input: { query: "note", limit: 3 }, rationale: "Search the user's own memory" }],
    });
  });
  assertEquals(calls, 2);
  assertEquals(result.ok, true);
});

Deno.test("planner does not make more than one repair attempt", async () => {
  let calls = 0;
  const memory = createTelegramMemorySearchTool("trusted-chat-900", async () => []);
  const result = await planAgentTask("Find my note", [memory.definition], async () => {
    calls++;
    return "not json";
  });
  assertEquals(calls, 2);
  assertEquals(result, { ok: false, reason: "invalid_planner_json" });
});
