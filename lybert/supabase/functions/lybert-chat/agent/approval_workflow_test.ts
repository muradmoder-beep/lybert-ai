import {
  approveAndExecute,
  createApprovalRequest,
  rejectApproval,
  type ApprovalRequest,
  type ApprovalStore,
} from "./approval_workflow.ts";
import type { JsonValue } from "./contracts.ts";

function assertEquals(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

class MemoryApprovalStore implements ApprovalStore {
  rows = new Map<string, ApprovalRequest>();
  async insert(request: ApprovalRequest) {
    if (this.rows.has(request.id)) return false;
    this.rows.set(request.id, structuredClone(request));
    return true;
  }
  async get(id: string, chatId: string, userId: string) {
    const row = this.rows.get(id);
    return row?.chatId === chatId && row.userId === userId ? structuredClone(row) : null;
  }
  async claim(input: { id: string; chatId: string; userId: string; planHash: string; now: string }) {
    const row = this.rows.get(input.id);
    if (!row || row.chatId !== input.chatId || row.userId !== input.userId || row.planHash !== input.planHash ||
      row.status !== "pending" || Date.parse(row.expiresAt) <= Date.parse(input.now)) return null;
    row.status = "executing";
    return structuredClone(row);
  }
  async settle(id: string, chatId: string, userId: string, status: "completed" | "failed") {
    const row = this.rows.get(id);
    if (!row || row.chatId !== chatId || row.userId !== userId || row.status !== "executing") return false;
    row.status = status;
    return true;
  }
  async reject(input: { id: string; chatId: string; userId: string; now: string }) {
    const row = this.rows.get(input.id);
    if (!row || row.chatId !== input.chatId || row.userId !== input.userId || row.status !== "pending") return "unavailable" as const;
    if (Date.parse(row.expiresAt) <= Date.parse(input.now)) {
      row.status = "expired";
      return "expired" as const;
    }
    row.status = "rejected";
    return "rejected" as const;
  }
}

const fixedNow = new Date("2026-12-22T12:00:00.000Z");
const base = {
  id: "approve_12345678",
  chatId: "chat-1",
  userId: "user-1",
  tool: "message.send",
  toolRisk: "write" as const,
  args: { text: "Hello" },
  summary: "Send a message",
  now: fixedNow,
};

Deno.test("creates a write approval with an immutable payload hash and expiry", async () => {
  const store = new MemoryApprovalStore();
  const request = await createApprovalRequest(store, base);
  assertEquals(request.status, "pending");
  assertEquals(request.expiresAt, "2026-12-22T12:10:00.000Z");
  assertEquals(request.planHash.length, 64);
  assertEquals((await store.get(request.id, "chat-1", "user-1"))?.planHash, request.planHash);
});

Deno.test("rejects approvals for read-only tools", async () => {
  let rejected = false;
  try {
    await createApprovalRequest(new MemoryApprovalStore(), { ...base, toolRisk: "read" });
  } catch {
    rejected = true;
  }
  assertEquals(rejected, true);
});

Deno.test("approval is scoped to the originating Telegram chat", async () => {
  const store = new MemoryApprovalStore();
  await createApprovalRequest(store, base);
  const result = await approveAndExecute(store, { id: base.id, chatId: "other-chat", userId: base.userId, now: fixedNow }, []);
  assertEquals(result.status, "unavailable");
});

Deno.test("expired approval cannot execute", async () => {
  const store = new MemoryApprovalStore();
  await createApprovalRequest(store, base);
  let called = false;
  const result = await approveAndExecute(store, {
    id: base.id, chatId: base.chatId, userId: base.userId, now: new Date("2026-12-22T12:11:00.000Z"),
  }, [{ name: base.tool, risk: "write", handler: async () => { called = true; return "sent"; } }]);
  assertEquals(result.status, "expired");
  assertEquals(called, false);
});

Deno.test("concurrent approvals execute a write action at most once", async () => {
  const store = new MemoryApprovalStore();
  await createApprovalRequest(store, base);
  let calls = 0;
  const tools = [{ name: base.tool, risk: "write" as const, handler: async () => {
    calls++;
    await Promise.resolve();
    return { sent: true } as JsonValue;
  } }];
  const results = await Promise.all([
    approveAndExecute(store, { id: base.id, chatId: base.chatId, userId: base.userId, now: fixedNow }, tools),
    approveAndExecute(store, { id: base.id, chatId: base.chatId, userId: base.userId, now: fixedNow }, tools),
  ]);
  assertEquals(calls, 1);
  assertEquals(results.filter((result) => result.status === "completed").length, 1);
  assertEquals((await store.get(base.id, base.chatId, base.userId))?.status, "completed");
});

Deno.test("unknown or non-write tools are never executed after approval", async () => {
  const store = new MemoryApprovalStore();
  await createApprovalRequest(store, base);
  let called = false;
  const result = await approveAndExecute(store, { id: base.id, chatId: base.chatId, userId: base.userId, now: fixedNow }, [
    { name: base.tool, risk: "read", handler: async () => { called = true; return null; } },
  ]);
  assertEquals(result.status, "failed");
  assertEquals(called, false);
  assertEquals((await store.get(base.id, base.chatId, base.userId))?.status, "failed");
});

Deno.test("reject command only changes a pending request once", async () => {
  const store = new MemoryApprovalStore();
  await createApprovalRequest(store, base);
  assertEquals(await rejectApproval(store, { id: base.id, chatId: base.chatId, userId: base.userId, now: fixedNow }), "rejected");
  assertEquals(await rejectApproval(store, { id: base.id, chatId: base.chatId, userId: base.userId, now: fixedNow }), "unavailable");
});

Deno.test("another Telegram sender in the same chat cannot approve the request", async () => {
  const store = new MemoryApprovalStore();
  await createApprovalRequest(store, base);
  let called = false;
  const result = await approveAndExecute(
    store,
    { id: base.id, chatId: base.chatId, userId: "different-user", now: fixedNow },
    [{ name: base.tool, risk: "write", handler: async () => { called = true; return "sent"; } }],
  );
  assertEquals(result.status, "unavailable");
  assertEquals(called, false);
});
