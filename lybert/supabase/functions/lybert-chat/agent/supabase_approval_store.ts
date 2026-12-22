import type { JsonValue } from "./contracts.ts";
import type { ApprovalRequest, ApprovalStore } from "./approval_workflow.ts";

type SupabaseApprovalStoreOptions = {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetcher?: typeof fetch;
};

class ApprovalStoreRequestError extends Error {
  constructor(readonly status: number) {
    super("Approval storage request failed.");
  }
}

type ApprovalRow = {
  id: string;
  chat_id: number | string;
  user_id: string;
  tool_name: string;
  input: Record<string, JsonValue>;
  summary: string;
  plan_hash: string;
  status: ApprovalRequest["status"];
  expires_at: string;
};

function toRequest(row: ApprovalRow): ApprovalRequest {
  return {
    id: row.id,
    chatId: String(row.chat_id),
    userId: row.user_id,
    tool: row.tool_name,
    input: row.input,
    summary: row.summary,
    planHash: row.plan_hash,
    status: row.status,
    expiresAt: row.expires_at,
  };
}

/**
 * Server-only adapter. Atomic state transitions are delegated to narrowly
 * scoped Postgres RPCs; the service-role key must never leave the Edge Function.
 */
export function createSupabaseApprovalStore(
  options: SupabaseApprovalStoreOptions,
): ApprovalStore {
  const baseUrl = options.supabaseUrl.replace(/\/+$/, "");
  const key = options.serviceRoleKey.trim();
  const fetcher = options.fetcher ?? fetch;
  if (!/^https:\/\//i.test(baseUrl) || !key) {
    throw new Error("Approval storage credentials are not configured.");
  }

  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  async function request(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await fetcher(`${baseUrl}/rest/v1/${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers || {}) },
      signal: init.signal ?? AbortSignal.timeout(4000),
    });
    const raw = await response.text();
    if (!response.ok) {
      // Do not leak Postgres details or credentials into the Telegram response.
      throw new ApprovalStoreRequestError(response.status);
    }
    return raw ? JSON.parse(raw) : null;
  }

  async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
    return await request(`rpc/${name}`, {
      method: "POST",
      body: JSON.stringify(args),
    });
  }

  return {
    async insert(value) {
      try {
        await request("telegram_agent_approvals", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            id: value.id,
            chat_id: value.chatId,
            user_id: value.userId,
            tool_name: value.tool,
            input: value.input,
            summary: value.summary,
            plan_hash: value.planHash,
            status: "pending",
            expires_at: value.expiresAt,
          }),
        });
        return true;
      } catch (error) {
        if (error instanceof ApprovalStoreRequestError && error.status === 409) return false;
        throw error;
      }
    },

    async get(id, chatId, userId) {
      const query = new URLSearchParams({
        select: "id,chat_id,user_id,tool_name,input,summary,plan_hash,status,expires_at",
        id: `eq.${id}`,
        chat_id: `eq.${chatId}`,
        user_id: `eq.${userId}`,
        limit: "1",
      });
      const rows = await request(`telegram_agent_approvals?${query.toString()}`);
      return Array.isArray(rows) && rows[0] ? toRequest(rows[0] as ApprovalRow) : null;
    },

    async claim(input) {
      const result = await rpc("claim_telegram_agent_approval", {
        p_approval_id: input.id,
        p_chat_id: input.chatId,
        p_user_id: input.userId,
        p_plan_hash: input.planHash,
      });
      const row = Array.isArray(result) ? result[0] : result;
      return row && typeof row === "object" ? toRequest(row as ApprovalRow) : null;
    },

    async settle(id, chatId, userId, status) {
      const query = new URLSearchParams({
        id: `eq.${id}`,
        chat_id: `eq.${chatId}`,
        user_id: `eq.${userId}`,
        status: "eq.executing",
        select: "id",
      });
      const rows = await request(`telegram_agent_approvals?${query.toString()}`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ status, updated_at: new Date().toISOString() }),
      });
      return Array.isArray(rows) && rows.length === 1;
    },

    async reject(input) {
      const result = await rpc("reject_telegram_agent_approval", {
        p_approval_id: input.id,
        p_chat_id: input.chatId,
        p_user_id: input.userId,
      });
      if (result === "rejected" || result === "expired") return result;
      return "unavailable";
    },
  };
}
