import { createSupabaseApprovalStore } from "./supabase_approval_store.ts";
import type { ApprovalRequest } from "./approval_workflow.ts";

function assertEquals(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const sample: ApprovalRequest = {
  id: "approve_12345678",
  chatId: "12345",
  userId: "12345",
  tool: "message.send",
  input: { text: "hello" },
  summary: "Send a message",
  planHash: "a".repeat(64),
  status: "pending",
  expiresAt: "2026-12-22T12:10:00.000Z",
};

Deno.test("Supabase approval adapter inserts only the server-side approval snapshot", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  const store = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co/",
    serviceRoleKey: "server-secret",
    fetcher: async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response("", { status: 201 });
    },
  });
  assertEquals(await store.insert(sample), true);
  assertEquals(capturedUrl, "https://example.supabase.co/rest/v1/telegram_agent_approvals");
  assertEquals((capturedInit?.headers as Record<string, string>).Authorization, "Bearer server-secret");
  const body = JSON.parse(String(capturedInit?.body));
  assertEquals(body.chat_id, "12345");
  assertEquals(body.plan_hash, sample.planHash);
  assertEquals(body.status, "pending");
  assertEquals(body.tool_name, "message.send");
});

Deno.test("Supabase approval adapter scopes reads by approval ID, chat ID and sender ID", async () => {
  let capturedUrl = "";
  const store = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "server-secret",
    fetcher: async (input) => {
      capturedUrl = String(input);
      return Response.json([{
        id: sample.id, chat_id: 12345, user_id: "12345", tool_name: sample.tool,
        input: sample.input, summary: sample.summary, plan_hash: sample.planHash,
        status: "pending", expires_at: sample.expiresAt,
      }]);
    },
  });
  const result = await store.get(sample.id, sample.chatId, sample.userId);
  assertEquals(result?.chatId, "12345");
  assertEquals(result?.tool, "message.send");
  const url = new URL(capturedUrl);
  assertEquals(url.searchParams.get("id"), `eq.${sample.id}`);
  assertEquals(url.searchParams.get("chat_id"), "eq.12345");
  assertEquals(url.searchParams.get("user_id"), "eq.12345");
});

Deno.test("Supabase approval adapter uses atomic claim RPC with the expected hash", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const claimed = {
    id: sample.id, chat_id: 12345, user_id: "12345", tool_name: sample.tool,
    input: sample.input, summary: sample.summary, plan_hash: sample.planHash,
    status: "executing", expires_at: sample.expiresAt,
  };
  const store = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "server-secret",
    fetcher: async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body));
      return Response.json([claimed]);
    },
  });
  const result = await store.claim({
    id: sample.id, chatId: sample.chatId, userId: sample.userId, planHash: sample.planHash, now: "2026-12-22T12:01:00.000Z",
  });
  assertEquals(capturedUrl, "https://example.supabase.co/rest/v1/rpc/claim_telegram_agent_approval");
  assertEquals(capturedBody.p_approval_id, sample.id);
  assertEquals(capturedBody.p_chat_id, sample.chatId);
  assertEquals(capturedBody.p_user_id, sample.userId);
  assertEquals(capturedBody.p_plan_hash, sample.planHash);
  assertEquals(result?.status, "executing");
});

Deno.test("Supabase approval adapter settles only executing records", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const store = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "server-secret",
    fetcher: async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body));
      return Response.json([{ id: sample.id }]);
    },
  });
  assertEquals(await store.settle(sample.id, sample.chatId, sample.userId, "completed"), true);
  const url = new URL(capturedUrl);
  assertEquals(url.searchParams.get("status"), "eq.executing");
  assertEquals(capturedBody.status, "completed");
});

Deno.test("Supabase approval adapter maps reject RPC results to a closed status set", async () => {
  const store = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "server-secret",
    fetcher: async () => Response.json("expired"),
  });
  assertEquals(await store.reject({ id: sample.id, chatId: sample.chatId, userId: sample.userId, now: sample.expiresAt }), "expired");
});


Deno.test("Supabase approval adapter treats only unique conflicts as duplicate IDs", async () => {
  const duplicateStore = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "server-secret",
    fetcher: async () => new Response("duplicate", { status: 409 }),
  });
  assertEquals(await duplicateStore.insert(sample), false);

  const unavailableStore = createSupabaseApprovalStore({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "server-secret",
    fetcher: async () => new Response("unavailable", { status: 503 }),
  });
  let propagated = false;
  try {
    await unavailableStore.insert(sample);
  } catch {
    propagated = true;
  }
  assertEquals(propagated, true);
});
