import type { JsonValue } from "./contracts.ts";
import { makeReadOnlyTool, type AgentToolRegistration } from "./executor.ts";

export type TelegramMemoryRecord = {
  content: string;
  category?: string | null;
  importance?: number | null;
};

export type MemorySearchBackend = (
  trustedTelegramChatId: string,
  query: string,
  limit: number,
) => Promise<readonly TelegramMemoryRecord[]>;

const MEMORY_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string", minLength: 1, maxLength: 80 },
    limit: { type: "integer", minimum: 1, maximum: 10 },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

/**
 * Creates a read-only memory tool scoped to one server-authenticated Telegram chat.
 * The trusted chat ID is captured by this factory and is never accepted from model input.
 */
export function createTelegramMemorySearchTool(
  trustedTelegramChatId: string,
  searchMemories: MemorySearchBackend,
): AgentToolRegistration {
  const trustedChatId = trustedTelegramChatId.trim();
  if (!trustedChatId || trustedChatId.length > 128) {
    throw new Error("A valid trusted Telegram chat identity is required.");
  }

  return {
    ...makeReadOnlyTool(
      "memory.search",
      "Search the current user's saved memories. Only provide a short search query and optional result limit.",
      async (input): Promise<JsonValue> => {
        const query = typeof input.query === "string" ? input.query.trim() : "";
        const requestedLimit = typeof input.limit === "number" ? input.limit : 5;
        if (!query || query.length > 80 || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 10) {
          throw new Error("Invalid memory search input.");
        }

        const rows = await searchMemories(trustedChatId, query, requestedLimit);
        return rows.slice(0, requestedLimit).flatMap((row) => {
          if (!row || typeof row.content !== "string" || !row.content.trim()) return [];
          const importance = typeof row.importance === "number" && Number.isFinite(row.importance)
            ? Math.max(1, Math.min(5, row.importance))
            : null;
          const category = typeof row.category === "string" && ["preference", "goal", "project", "habit", "general"].includes(row.category)
            ? row.category
            : "general";
          return [{
            content: row.content.trim().slice(0, 500),
            category,
            importance,
          }];
        }) as JsonValue;
      },
      { timeoutMs: 3000, maxOutputChars: 4000 },
    ),
    definition: {
      name: "memory.search",
      description: "Search the current user's saved memories.",
      risk: "read",
      inputSchema: MEMORY_SEARCH_SCHEMA,
      timeoutMs: 3000,
      maxOutputChars: 4000,
    },
  };
}


export type SupabaseMemoryBackendOptions = {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetcher?: typeof fetch;
};

/**
 * Server-only Supabase REST adapter. It fetches rows strictly scoped by the
 * trusted Telegram chat ID, then performs literal substring matching locally
 * so user search text cannot alter PostgREST filter syntax.
 */
export function createSupabaseMemorySearchBackend(
  options: SupabaseMemoryBackendOptions,
): MemorySearchBackend {
  const baseUrl = options.supabaseUrl.replace(/\\/+$/, "");
  const serviceRoleKey = options.serviceRoleKey.trim();
  const fetcher = options.fetcher ?? fetch;
  if (!/^https:\\/\\//i.test(baseUrl) || !serviceRoleKey) {
    throw new Error("Supabase server credentials are not configured.");
  }

  return async (trustedTelegramChatId, query, limit) => {
    const url = new URL(`${baseUrl}/rest/v1/telegram_memories`);
    url.searchParams.set("select", "content,category,importance,updated_at");
    url.searchParams.set("chat_id", `eq.${trustedTelegramChatId}`);
    url.searchParams.set("order", "importance.desc,updated_at.desc");
    url.searchParams.set("limit", "100");

    const response = await fetcher(url.toString(), {
      method: "GET",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      // Do not leak database response bodies or credentials into tool output.
      throw new Error("Memory storage is temporarily unavailable.");
    }

    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new Error("Memory storage returned an invalid response.");
    const needle = query.trim().toLocaleLowerCase();
    return rows
      .filter((row): row is TelegramMemoryRecord => !!row && typeof row === "object" &&
        typeof (row as TelegramMemoryRecord).content === "string" &&
        (row as TelegramMemoryRecord).content.toLocaleLowerCase().includes(needle))
      .slice(0, limit);
  };
}

export function createSupabaseTelegramMemorySearchTool(
  trustedTelegramChatId: string,
  options: SupabaseMemoryBackendOptions,
): AgentToolRegistration {
  return createTelegramMemorySearchTool(
    trustedTelegramChatId,
    createSupabaseMemorySearchBackend(options),
  );
}
