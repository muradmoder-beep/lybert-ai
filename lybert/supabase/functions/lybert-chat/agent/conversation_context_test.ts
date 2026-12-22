import { buildConversationContents, buildConversationSystemPrompt } from "./conversation_context.ts";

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

Deno.test("system prompt resolves short confirmations and avoids repeated questions", () => {
  const prompt = buildConversationSystemPrompt("ПАМЯТЬ: любит короткие ответы");
  if (!prompt.includes("«да», «нет», «хорошо», «давай», «продолжаем»")) throw new Error("Missing short-confirmation guidance");
  if (!prompt.includes("Не задавай повторно вопрос")) throw new Error("Missing anti-repeat guidance");
  if (!prompt.includes("ПАМЯТЬ: любит короткие ответы")) throw new Error("Memory context was dropped");
});
