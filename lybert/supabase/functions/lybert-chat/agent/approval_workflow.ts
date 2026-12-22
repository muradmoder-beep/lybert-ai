import type { JsonValue } from "./contracts.ts";

export type ApprovalStatus =
  | "pending"
  | "rejected"
  | "expired"
  | "executing"
  | "completed"
  | "failed";

export type ApprovalRequest = {
  id: string;
  chatId: string;
  userId: string;
  tool: string;
  input: Record<string, JsonValue>;
  summary: string;
  planHash: string;
  status: ApprovalStatus;
  expiresAt: string;
};

export type ApprovalStore = {
  insert(request: ApprovalRequest): Promise<boolean>;
  get(id: string, chatId: string, userId: string): Promise<ApprovalRequest | null>;
  /** Must atomically change pending -> executing only if chat, user, hash and expiry match. */
  claim(input: { id: string; chatId: string; userId: string; planHash: string; now: string }): Promise<ApprovalRequest | null>;
  /** Must only settle a request currently in executing state and in the same chat/user scope. */
  settle(id: string, chatId: string, userId: string, status: "completed" | "failed"): Promise<boolean>;
  reject(input: { id: string; chatId: string; userId: string; now: string }): Promise<"rejected" | "expired" | "unavailable">;
};

export type ApprovalTool = {
  name: string;
  risk: "read" | "simulated" | "write";
  handler: (input: Record<string, JsonValue>, context: { userId: string; requestId: string }) => Promise<JsonValue>;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function hashApprovalPayload(payload: {
  chatId: string;
  userId: string;
  tool: string;
  input: Record<string, JsonValue>;
}): Promise<string> {
  const bytes = new TextEncoder().encode(stableJson(payload));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createApprovalRequest(
  store: ApprovalStore,
  input: {
    id: string;
    chatId: string;
    userId: string;
    tool: string;
    toolRisk: "read" | "simulated" | "write";
    args: Record<string, JsonValue>;
    summary: string;
    now?: Date;
    ttlMs?: number;
  },
): Promise<ApprovalRequest> {
  if (input.toolRisk !== "write") throw new Error("approval_only_for_write_tools");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(input.id)) throw new Error("invalid_approval_id");
  if (!input.chatId || !input.userId || !input.tool || !input.summary.trim()) throw new Error("invalid_approval_request");
  const now = input.now ?? new Date();
  const ttlMs = Math.min(Math.max(input.ttlMs ?? 10 * 60_000, 60_000), 60 * 60_000);
  const payload = { chatId: input.chatId, userId: input.userId, tool: input.tool, input: input.args };
  const request: ApprovalRequest = {
    id: input.id,
    ...payload,
    input: input.args,
    summary: input.summary.trim().slice(0, 500),
    planHash: await hashApprovalPayload(payload),
    status: "pending",
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  };
  if (!await store.insert(request)) throw new Error("approval_id_conflict");
  return request;
}

export async function approveAndExecute(
  store: ApprovalStore,
  input: { id: string; chatId: string; userId: string; now?: Date },
  tools: readonly ApprovalTool[],
): Promise<{ status: "completed" | "failed" | "unavailable" | "expired"; output?: JsonValue }> {
  const now = (input.now ?? new Date()).toISOString();
  const request = await store.get(input.id, input.chatId, input.userId);
  if (!request) return { status: "unavailable" };
  if (request.status !== "pending") return { status: "unavailable" };
  if (Date.parse(request.expiresAt) <= Date.parse(now)) {
    await store.reject({ id: request.id, chatId: input.chatId, userId: input.userId, now });
    return { status: "expired" };
  }

  // The store's compare-and-set claim is the replay/concurrency boundary.
  const claimed = await store.claim({
    id: request.id,
    chatId: input.chatId,
    userId: input.userId,
    planHash: request.planHash,
    now,
  });
  if (!claimed) return { status: "unavailable" };

  // Verify the exact persisted action snapshot again after the atomic claim.
  const claimedHash = await hashApprovalPayload({
    chatId: claimed.chatId,
    userId: claimed.userId,
    tool: claimed.tool,
    input: claimed.input,
  });
  if (
    claimed.id !== request.id ||
    claimed.chatId !== input.chatId ||
    claimed.userId !== input.userId ||
    claimed.status !== "executing" ||
    claimedHash !== claimed.planHash ||
    claimedHash !== request.planHash
  ) {
    await store.settle(request.id, input.chatId, input.userId, "failed");
    return { status: "failed" };
  }

  const tool = tools.find((candidate) => candidate.name === claimed.tool && candidate.risk === "write");
  if (!tool) {
    await store.settle(claimed.id, input.chatId, input.userId, "failed");
    return { status: "failed" };
  }

  try {
    const output = await tool.handler(claimed.input, {
      userId: claimed.userId,
      requestId: `approval-${claimed.id}`,
    });
    const settled = await store.settle(claimed.id, input.chatId, input.userId, "completed");
    return settled ? { status: "completed", output } : { status: "failed" };
  } catch {
    await store.settle(claimed.id, input.chatId, input.userId, "failed");
    return { status: "failed" };
  }
}

export async function rejectApproval(
  store: ApprovalStore,
  input: { id: string; chatId: string; userId: string; now?: Date },
): Promise<"rejected" | "expired" | "unavailable"> {
  return await store.reject({
    id: input.id,
    chatId: input.chatId,
    userId: input.userId,
    now: (input.now ?? new Date()).toISOString(),
  });
}
