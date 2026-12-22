import { createSupabaseMemorySearchBackend } from "./memory_tools.ts";
import { buildAgentPlannerSystemPrompt, buildAnswerConsistencyPrompt, buildConversationContents, buildConversationSystemPrompt, buildConversationSummaryPrompt, LYBERT_SELF_MODEL, sanitizeConversationSummary, shouldRefreshConversationSummary, shouldVerifyAnswerConsistency } from "./conversation_context.ts";

Deno.test("conversation history is restored to chronological order", () => {
  const messages = buildConversationContents([
    { role: "user", content: "последнее сообщение" },
    { role: "assistant", content: "предыдущий ответ" },
    { role: "user", content: "первое сообщение" },
  ]);
  if (messages.length !== 3) throw new Error("Expected three messages");
  if (messages[0].parts[0].text !== "первое сообщение") throw new Error("Oldest message must come first");
  if (messages[2].parts[0].text !== "последнее сообщение") throw new Error("Newest message must remain last");
  if (messages[1].role !== "model") throw new Error("Assistant role must map to Gemini model role");
});

Deno.test("conversation history is bounded and keeps the newest user turn", () => {
  const messages = buildConversationContents([
    { role: "user", content: "последний вопрос" },
    { role: "assistant", content: "x".repeat(20_000) },
    { role: "user", content: "старый вопрос" },
  ]);
  const total = messages.reduce((sum, item) => sum + item.parts[0].text.length, 0);
  if (total > 18_000) throw new Error("History exceeded total character budget");
  if (messages[messages.length - 1]?.parts[0].text !== "последний вопрос") throw new Error("Latest user turn must be preserved");
});

Deno.test("LYBERT self-model distinguishes deployed capabilities from plans and human consciousness", () => {
  const prompt = buildConversationSystemPrompt();
  const requiredFacts = [
    "ПАСПОРТ LYBERT AI",
    "долговременная память пользователя",
    "веб-поиск",
    "команда /agent",
    "предварительного подтверждения пользователя",
    "не обладаешь доказанным сознанием",
    "самостоятельной отправки сообщений или звонков",
    "Никогда не выдавай план за реализованную функцию",
  ];
  for (const fact of requiredFacts) {
    if (!prompt.includes(fact)) throw new Error("Missing self-model fact: " + fact);
  }
  if (!LYBERT_SELF_MODEL.includes("ЧЕГО ПОКА НЕТ")) throw new Error("Missing capability limitations");
});

Deno.test("agent planner receives the same truthful self-model and strict tool boundaries", () => {
  const prompt = buildAgentPlannerSystemPrompt();
  if (!prompt.includes(LYBERT_SELF_MODEL)) throw new Error("Planner must receive LYBERT's self-model");
  if (!prompt.includes("Используй только явно зарегистрированные инструменты")) {
    throw new Error("Planner must be restricted to registered tools");
  }
  if (!prompt.includes("memory.remember только если пользователь явно попросил")) {
    throw new Error("Memory writes must remain explicitly user-requested");
  }
});

Deno.test("system prompt resolves short confirmations and avoids repeated questions", () => {
  const prompt = buildConversationSystemPrompt("ПАМЯТЬ: любит короткие ответы");
  if (!prompt.includes("«да», «нет», «хорошо», «давай», «продолжаем»")) throw new Error("Missing short-confirmation guidance");
  if (!prompt.includes("Не задавай повторно вопрос")) throw new Error("Missing anti-repeat guidance");
  if (!prompt.includes("ПАМЯТЬ: любит короткие ответы")) throw new Error("Memory context was dropped");
  if (!prompt.includes("молча проведи короткую самопроверку")) throw new Error("Missing answer self-check guidance");
  if (!prompt.includes("Если обнаружил ошибку или противоречие — исправь ответ")) throw new Error("Missing self-correction guidance");
  if (!prompt.includes("разбей её на небольшие проверяемые шаги")) throw new Error("Missing structured problem-solving guidance");
  if (!prompt.includes("пересчитай важные числа независимым способом")) throw new Error("Missing result verification guidance");
  if (!prompt.includes("не раскрывай скрытые внутренние рассуждения")) throw new Error("Hidden reasoning must not be exposed");
});


Deno.test("rolling summary waits for a useful batch and is bounded", () => {
  if (shouldRefreshConversationSummary(4)) throw new Error("Should wait for a batch of five");
  if (!shouldRefreshConversationSummary(5)) throw new Error("Five older messages should trigger summarization");
  const prompt = buildConversationSummaryPrompt("Старое резюме", [
    { role: "user", content: "Выбрали второй вариант" },
    { role: "assistant", content: "Продолжаем с ним" },
  ]);
  if (!prompt.includes("Старое резюме") || !prompt.includes("Выбрали второй вариант")) {
    throw new Error("Summary prompt must combine previous summary and new turns");
  }
  if (sanitizeConversationSummary("  новое резюме  ") !== "новое резюме") {
    throw new Error("Summary output should be trimmed");
  }
  if (sanitizeConversationSummary("x".repeat(3000)).length !== 2400) {
    throw new Error("Summary output must be capped");
  }
});


Deno.test("memory search ranks semantically relevant Russian memories", async () => {
  const backend = createSupabaseMemorySearchBackend({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "test-key",
    fetcher: async () => new Response(JSON.stringify([
      { content: "Проект LYBERT AI — личный помощник", category: "project", importance: 5, updated_at: "2026-01-02" },
      { content: "Предпочитает короткие и понятные ответы", category: "preference", importance: 3, updated_at: "2026-01-01" },
      { content: "Тренируется дома без гантелей", category: "habit", importance: 2, updated_at: "2025-12-01" },
    ]), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  const results = await backend("trusted-chat-1", "какие ответы предпочитаю короткие", 5);
  if (results[0]?.content !== "Предпочитает короткие и понятные ответы") {
    throw new Error("Relevant preference should rank first");
  }
});

Deno.test("memory search excludes unrelated memories", async () => {
  const backend = createSupabaseMemorySearchBackend({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "test-key",
    fetcher: async () => new Response(JSON.stringify([
      { content: "Предпочитает короткие и понятные ответы", category: "preference", importance: 3, updated_at: "2026-01-01" },
    ]), { status: 200 }),
  });
  const results = await backend("trusted-chat-1", "где находится ближайший аэропорт", 5);
  if (results.length !== 0) throw new Error("Unrelated memories must not be returned");
});

Deno.test("numeric answers receive a consistency review when the user asks for calculations", () => {
  if (!shouldVerifyAnswerConsistency("Сколько не хватает до 5 000 €, если накоплено 2 500 €?", "До 5 000 € не хватает 1 500 €. Расчёт: 5 000 - 2 500 = 2 500 €.")) {
    throw new Error("Numeric calculation should trigger consistency review");
  }
  if (shouldVerifyAnswerConsistency("Привет, как дела?", "Всё хорошо!")) {
    throw new Error("Ordinary conversation must not trigger an extra model call");
  }
  const prompt = buildAnswerConsistencyPrompt("Сколько не хватает?", "Не хватает 1 500 €, но расчёт даёт 2 500 €.");
  for (const phrase of ["внутреннюю согласованность", "Пересчитай арифметику независимо", "полностью исправленный краткий ответ"]) {
    if (!prompt.includes(phrase)) throw new Error("Missing verifier instruction: " + phrase);
  }
});
