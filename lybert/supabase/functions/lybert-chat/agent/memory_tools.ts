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

const SEARCH_STOP_WORDS = new Set([
  "и", "а", "но", "по", "для", "мне", "мой", "моя", "мои", "моё", "это",
  "как", "что", "в", "на", "у", "из", "о", "об", "the", "my", "me", "about",
]);

function normalizeMemoryToken(token: string): string {
  const value = token.toLocaleLowerCase("ru").replace(/ё/g, "е");
  // Collapse common Russian inflections and conversational paraphrases.
  if (/^предпочит|^предпочтен|^предпочт/.test(value) || /^любим|^удобн|^комфорт|^нрав/.test(value)) return "preference";
  if (/^ответ|^отвеч|^получ|^дава|^формат/.test(value)) return "answer";
  if (/^коротк|^кратк|^лаконич/.test(value)) return "concise";
  if (/^понятн|^ясн/.test(value)) return "clear";
  if (/^запомн|^памят/.test(value)) return "memory";
  if (/^цель|^цел/.test(value)) return "goal";
  if (/^проект/.test(value)) return "project";
  // A light suffix stemmer handles ordinary case/number endings without
  // requiring an external NLP service or sending private memories to a model.
  return value.replace(/(иями|ями|ами|ого|ему|ому|ыми|ими|ая|яя|ое|ее|ые|ие|ый|ий|ой|ых|их|ам|ям|ом|ем|ах|ях|ов|ев|ей|ы|и|а|я|у|ю|е|о)$/u, "");
}

function searchTokens(value: string): string[] {
  return [...new Set(
    (value.toLocaleLowerCase("ru").replace(/ё/g, "е").match(/[\p{L}\p{N}]+/gu) || [])
      .filter((token) => !SEARCH_STOP_WORDS.has(token))
      .map(normalizeMemoryToken)
      .filter((token) => token.length > 1),
  )];
}

function scoreMemory(query: string, content: string): number {
  const normalizedQuery = query.toLocaleLowerCase("ru");
  if (content.toLocaleLowerCase("ru").includes(normalizedQuery)) return 3;
  const queryTokens = searchTokens(query);
  const memoryTokens = new Set(searchTokens(content));
  if (!queryTokens.length) return 0;
  const overlap = queryTokens.filter((token) => memoryTokens.has(token)).length;
  return overlap / queryTokens.length;
}

/**
 * Server-only Supabase REST adapter. It fetches rows strictly scoped by the
 * trusted Telegram chat ID, then ranks candidates locally using normalized
 * Russian/English tokens. Search text never enters PostgREST filter syntax.
 */
export function createSupabaseMemorySearchBackend(
  options: SupabaseMemoryBackendOptions,
): MemorySearchBackend {
  const baseUrl = options.supabaseUrl.replace(/\/+$/, "");
  const serviceRoleKey = options.serviceRoleKey.trim();
  const fetcher = options.fetcher ?? fetch;
  if (!/^https:\/\//i.test(baseUrl) || !serviceRoleKey) {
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
    return rows
      .filter((row): row is TelegramMemoryRecord => !!row && typeof row === "object" &&
        typeof (row as TelegramMemoryRecord).content === "string")
      .map((row) => ({ row, score: scoreMemory(query, row.content) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.row);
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
