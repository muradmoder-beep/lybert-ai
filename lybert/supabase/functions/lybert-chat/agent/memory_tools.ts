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
