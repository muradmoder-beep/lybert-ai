// Setup credential is stored only as a Cloudflare Worker secret.

const SUPABASE_FUNCTION = "https://hglvrvfffgjnffiwtidv.supabase.co/functions/v1/lybert-chat";
let commandMenuConfigured = false;

async function webhookSecret(token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function telegram(token, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || "Telegram API error");
  return data.result;
}

async function handleTelegram(request, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return new Response("Telegram bot token is not configured", { status: 503 });

  const expectedSecret = await webhookSecret(token);
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== expectedSecret) {
    return new Response("Unauthorized", { status: 401 });
  }
  if (!commandMenuConfigured) {
    try {
      await telegram(token, "setMyCommands", { commands: [
        { command: "start", description: "Начать общение с LYBERT" },
        { command: "help", description: "Показать все команды" },
        { command: "new", description: "Начать новый диалог" },
        { command: "memory", description: "Посмотреть сохранённую память" },
        { command: "forget", description: "Удалить выбранные воспоминания" },
        { command: "clearhistory", description: "Очистить историю с подтверждением" },
        { command: "agent", description: "Поручить агенту задачу" },
        { command: "compare", description: "Сравнить загруженные документы" },
        { command: "approve", description: "Подтвердить действие" },
        { command: "reject", description: "Отменить действие" }
      ] });
      commandMenuConfigured = true;
    } catch (error) {
      console.warn("LYBERT command menu update failed:", error?.message || String(error));
    }
  }

  const update = await request.json();
  const message = update?.message;
  const chatId = message?.chat?.id;
  const text = message?.text?.trim() || (message?.document ? "[document]" : "");
  const updateId = Number(update?.update_id);
  if (!chatId || !text) return new Response("ok");
  if (!Number.isSafeInteger(updateId)) return new Response("Invalid Telegram update", { status: 400 });

  const callFunction = async (payload) => {
    const response = await fetch(SUPABASE_FUNCTION, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${env.LYBERT_INTERNAL_SECRET || token}`
      },
      body: JSON.stringify(payload)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result?.error || `LYBERT API error: ${response.status}`);
    return result;
  };

  const profile = {
    chat_id: chatId,
    user_id: message.from?.id != null ? String(message.from.id) : "",
    chat_type: message.chat?.type || "",
    username: message.from?.username || null,
    first_name: message.from?.first_name || null,
    last_name: message.from?.last_name || null
  };

  const claim = await callFunction({ action: "claim_update", update_id: updateId, chat_id: chatId });
  if (claim.state === "completed" && typeof claim.response_text === "string") {
    await telegram(token, "sendMessage", { chat_id: chatId, text: claim.response_text });
    return new Response("ok");
  }
  if (claim.state === "conflict") {
    // A mismatched or invalid update must not be retried forever by Telegram.
    return new Response("ok");
  }
  if (claim.state !== "claimed") {
    // Telegram will retry while another delivery is processing this update.
    return new Response("Update is already processing", { status: 503 });
  }

  let statusMessageId = null;
  let statusTimer = null;
  let statusUpdates = Promise.resolve();
  let statusPhase = 0;
  const isCompareCommand = /^\/compare(?:@\w+)?(?:\s+|$)/i.test(text);
  const isAgentCommand = /^\/agent(?:@\w+)?(?:\s+|$)/i.test(text);
  const shouldShowProgress = !!message?.document || isCompareCommand || isAgentCommand || (!text.startsWith("/") && text.length > 0);
  if (shouldShowProgress) {
    let phases;
    if (message?.document) phases = ["Читаю документ…", "Извлекаю главное…", "Готовлю пересказ…"];
    else if (isCompareCommand) phases = ["Изучаю документы…", "Сопоставляю данные…", "Проверяю расхождения…"];
    else if (isAgentCommand) phases = ["Планирую задачу…", "Выполняю шаги…", "Проверяю результат…"];
    else if (/(?:найди|поищи|проверь|источник|ссылк|актуальн|последн|сегодня|новост|цена|погода|search|latest|today)/i.test(text)) phases = ["Ищу информацию…", "Сверяю найденное…", "Готовлю ответ…"];
    else if (/(?:рассчитай|посчитай|сколько|сумма|накоп|не хватает|хватит ли|\d)/i.test(text)) phases = ["Думаю…", "Проверяю расчёт…", "Формирую ответ…"];
    else phases = ["Думаю…", "Размышляю…", "Готовлю ответ…"];
    try {
      const status = await telegram(token, "sendMessage", { chat_id: chatId, text: phases[0] });
      statusMessageId = status?.message_id || null;
      if (statusMessageId) {
        statusTimer = setInterval(() => {
          statusPhase = (statusPhase + 1) % phases.length;
          statusUpdates = statusUpdates.then(async () => {
            if (!statusTimer || !statusMessageId) return;
            await telegram(token, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
            await telegram(token, "editMessageText", { chat_id: chatId, message_id: statusMessageId, text: phases[statusPhase] });
          }).catch(() => {});
        }, 2600);
      }
    } catch (error) {
      console.warn("LYBERT progress message failed:", error?.message || String(error));
    }
  }

  try {
    let result;
    if (text === "/start") {
      result = await callFunction({ action: "start", ...profile, update_id: updateId });
    } else if (text === "/new") {
      result = await callFunction({ action: "new", ...profile, update_id: updateId });
    } else if (/^\/approve(?:@\w+)?(?:\s+|$)/i.test(text)) {
      const match = text.match(/^\/approve(?:@\w+)?\s+([A-Za-z0-9_-]{8,64})$/i);
      result = await callFunction({
        action: match ? "approve_agent_action" : "approval_usage",
        ...profile,
        update_id: updateId,
        approval_id: match?.[1] || null
      });
    } else if (/^\/reject(?:@\w+)?(?:\s+|$)/i.test(text)) {
      const match = text.match(/^\/reject(?:@\w+)?\s+([A-Za-z0-9_-]{8,64})$/i);
      result = await callFunction({
        action: match ? "reject_agent_action" : "approval_usage",
        ...profile,
        update_id: updateId,
        approval_id: match?.[1] || null
      });
    } else if (/^\/compare(?:@\w+)?(?:\s+|$)/i.test(text)) {
      const requestedTask = text.replace(/^\/compare(?:@\w+)?\s*/i, "").trim();
      const pending = await callFunction({ action: "list_pending_documents", ...profile });
      const docs = Array.isArray(pending?.documents) ? pending.documents : [];
      if (docs.length < 2) {
        result = { text: "Для сравнения нужно минимум два документа. Отправь мне 2–5 файлов TXT, PDF или DOCX по отдельности, а затем напиши /compare." };
      } else {
        const documents = [];
        let totalBytes = 0;
        for (const item of docs) {
          const fileInfo = await telegram(token, "getFile", { file_id: item.telegram_file_id });
          const filePath = String(fileInfo?.file_path || "");
          if (!filePath || filePath.startsWith("/") || filePath.includes("..")) throw new Error("Invalid Telegram file path");
          const download = await fetch("https://api.telegram.org/file/bot" + token + "/" + filePath);
          if (!download.ok) throw new Error("Не удалось скачать один из документов.");
          const bytes = new Uint8Array(await download.arrayBuffer());
          totalBytes += bytes.length;
          if (bytes.length > 5 * 1024 * 1024 || totalBytes > 5 * 1024 * 1024) throw new Error("Общий размер документов для сравнения не должен превышать 4 МБ.");
          let binary = "";
          for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
          documents.push({ id: item.id, file_name: item.file_name, mime_type: item.mime_type, file_base64: btoa(binary) });
        }
        const compared = await callFunction({ action: "document_compare_task", ...profile, documents, task: requestedTask || "Сравни документы и найди различия, совпадения и противоречия." });
        if (compared?.error) throw new Error(compared.error);
        await callFunction({ action: "consume_pending_documents", ...profile, ids: docs.map((item) => item.id) });
        result = { text: compared?.text || "Не удалось получить результат сравнения." };
      }
    } else if (/^\/agent(?:@\w+)?(?:\s+|$)/i.test(text)) {
      const task = text.replace(/^\/agent(?:@\w+)?\s*/i, "").trim();
      if (!task) {
        result = { text: "Напиши задачу после команды. Например: /agent найди в моей памяти предпочтения по ответам" };
      } else {
        const agentResponse = await callFunction({
          action: "agent_task",
          ...profile,
          update_id: updateId,
          task: task.slice(0, 4000)
        });
        const agent = agentResponse?.agent;
        const execution = agent?.execution;
        if (agent?.status === "executed" && execution?.status === "completed") {
          const successfulSteps = execution.steps?.filter((step) => step.status === "success") || [];
          const details = successfulSteps.flatMap((step) => {
            if (step.stepId && step.output && !Array.isArray(step.output) && typeof step.output === "object") {
              const page = step.output;
              if (typeof page.text === "string") {
                const pageText = page.text.trim().slice(0, 3500);
                return pageText
                  ? ["Содержимое страницы (" + String(page.url || "веб-страница") + "):\n\n" + pageText]
                  : [];
              }
            }
            if (step.stepId && step.output && Array.isArray(step.output)) {
              return step.output.flatMap((item) => {
                if (typeof item?.content === "string") return ["• " + item.content];
                if (typeof item?.title === "string" && typeof item?.url === "string" && /^https?:\/\//i.test(item.url)) {
                  return ["• " + item.title + (typeof item.snippet === "string" && item.snippet ? "\n  " + item.snippet : "") + "\n  " + item.url];
                }
                return [];
              });
            }
            return [];
          }).join("\n\n");
          result = {
            text: details
              ? execution.summary + "\n\n" + details
              : "Проверил, но подходящих результатов не нашёл."
          };
        } else if (
          agent?.status === "executed" &&
          execution?.status === "awaiting_approval" &&
          typeof agent.approval?.id === "string"
        ) {
          result = {
            text: "Перед сохранением нужно твоё подтверждение.\n\n" +
              "Текст: " + String(agent.approval.preview?.content || "").slice(0, 1000) + "\n" +
              "Категория: " + String(agent.approval.preview?.category || "general") + "\n" +
              "Важность: " + String(agent.approval.preview?.importance || 3) + "\n\n" +
              "/approve " + agent.approval.id + " — подтвердить\n" +
              "/reject " + agent.approval.id + " — отменить\n" +
              "Запрос действует 10 минут."
          };
        } else if (agent?.status === "rejected") {
          result = { text: "Не удалось безопасно составить план для этой задачи. Попробуй сформулировать запрос точнее." };
        } else {
          result = { text: "Не получилось выполнить задачу безопасным способом." };
        }
      }
    } else if (message?.document) {
      const doc = message.document;
      const mime = String(doc.mime_type || "");
      const name = String(doc.file_name || "document");
      const allowed = mime === "text/plain" || mime === "application/pdf" || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || /\.(txt|pdf|docx)$/i.test(name);
      if (!allowed) result = { text: "Пока поддерживаю только TXT, PDF и DOCX." };
      else if (!Number.isFinite(doc.file_size) || doc.file_size > 5 * 1024 * 1024) result = { text: "Файл слишком большой. Максимальный размер — 5 МБ." };
      else {
        const fileInfo = await telegram(token, "getFile", { file_id: doc.file_id });
        const filePath = String(fileInfo?.file_path || "");
        if (!filePath || filePath.startsWith("/") || filePath.includes("..")) throw new Error("Invalid Telegram file path");
        const download = await fetch("https://api.telegram.org/file/bot" + token + "/" + filePath);
        if (!download.ok) throw new Error("Не удалось скачать файл из Telegram.");
        const bytes = new Uint8Array(await download.arrayBuffer());
        if (bytes.length > 5 * 1024 * 1024) throw new Error("Файл превышает лимит 5 МБ.");
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        try {
          const docResult = await callFunction({ action: "document_task", ...profile, update_id: updateId, file_name: name, mime_type: mime, file_base64: btoa(binary) });
          result = { text: docResult?.text || docResult?.error || "Не удалось прочитать документ." };
          if (profile.chat_type === "private" && profile.user_id) {
            try {
              await callFunction({ action: "store_document_reference", ...profile, telegram_file_id: doc.file_id, file_name: name, mime_type: mime, file_size: bytes.length });
              result.text += "\n\nФайл добавлен в список для сравнения. Можешь отправить ещё документы, затем напиши /compare (до 5 файлов, хранение 24 часа).";
            } catch (storeError) {
              console.warn("LYBERT pending document store failed:", storeError?.message || String(storeError));
              result.text += "\n\nНе удалось добавить файл в очередь для сравнения. Возможно, там уже 5 документов.";
            }
          }
        } catch (error) {
          const message = error?.message || String(error);
          if (!message.includes("Чтение файлов доступно только в личном чате.")) throw error;
          result = { text: "Чтение файлов доступно только в личном чате." };
          const completed = await callFunction({
            action: "complete_update",
            chat_id: chatId,
            update_id: updateId,
            response_text: result.text
          });
          if (completed?.ok !== true) throw new Error("Could not acknowledge rejected document update");
        }
      }
    } else {
      result = await callFunction({
        ...profile,
        update_id: updateId,
        message: text.slice(0, 12000)
      });
    }

    const answer = String(result?.text || result?.error || "Не получилось получить ответ. Попробуй ещё раз.").slice(0, 4000);
    // Agent results are produced in the Worker branch, so persist their reply
    // through the same idempotency RPC before sending it to Telegram.
    if (/^\/(?:agent|compare)(?:@\w+)?(?:\s+|$)/i.test(text)) {
      const completed = await callFunction({
        action: "complete_update",
        chat_id: chatId,
        update_id: updateId,
        response_text: answer
      });
      if (completed?.ok !== true) throw new Error("Could not persist agent update response");
    }
    // Other Edge Function actions persist their replies before returning.
    if (statusTimer) clearInterval(statusTimer);
    await statusUpdates;
    if (statusMessageId) {
      try {
        await telegram(token, "editMessageText", { chat_id: chatId, message_id: statusMessageId, text: answer });
      } catch {
        await telegram(token, "sendMessage", { chat_id: chatId, text: answer });
      }
    } else {
      await telegram(token, "sendMessage", { chat_id: chatId, text: answer });
    }
    return new Response("ok");
  } catch (error) {
    if (statusTimer) clearInterval(statusTimer);
    await statusUpdates;
    if (statusMessageId) {
      await telegram(token, "editMessageText", { chat_id: chatId, message_id: statusMessageId, text: "Не удалось завершить запрос. Попробуй ещё раз." }).catch(() => {});
    }
    console.error("LYBERT webhook processing error:", error?.message || String(error));
    try {
      await callFunction({ action: "release_update", update_id: updateId, chat_id: chatId });
    } catch (releaseError) {
      console.error("LYBERT update release error:", releaseError?.message || String(releaseError));
      // The two-minute claim lease allows recovery if release itself is unavailable.
    }
    return new Response("Webhook processing failed", { status: 500 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/telegram/setup" && request.method === "GET") {
      if (!env.SETUP_KEY || url.searchParams.get("key") !== env.SETUP_KEY) {
        return new Response("Not found", { status: 404 });
      }
      if (!env.TELEGRAM_BOT_TOKEN) {
        return new Response("TELEGRAM_BOT_TOKEN secret is missing", { status: 503 });
      }
      try {
        const secret = await webhookSecret(env.TELEGRAM_BOT_TOKEN);
        const result = await telegram(env.TELEGRAM_BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/telegram/webhook`,
          secret_token: secret,
          allowed_updates: ["message"],
          drop_pending_updates: true
        });
        return Response.json({ ok: true, webhook_set: result });
      } catch (error) {
        return Response.json({ ok: false, error: error?.message || "Webhook setup failed" }, { status: 502 });
      }
    }

    if (url.pathname === "/telegram/webhook") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      try {
        return await handleTelegram(request, env);
      } catch (error) {
        console.error("LYBERT webhook handler failed:", error?.message || String(error));
        return new Response("Webhook processing failed", { status: 500 });
      }
    }

    if (url.pathname.startsWith("/hf/")) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405 });
      }

      const upstreamPath = url.pathname.slice(4);
      const allowedPrefix = "onnx-community/SmolLM2-135M-Instruct-ONNX-MHA/";
      if (!upstreamPath.startsWith(allowedPrefix) || upstreamPath.includes("..")) {
        return new Response("Model path is not allowed", { status: 403 });
      }

      const upstreamUrl = new URL(upstreamPath + url.search, "https://huggingface.co/");
      const headers = new Headers();
      for (const name of ["accept", "range", "if-range", "if-none-match", "if-modified-since"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }

      try {
        const upstream = await fetch(upstreamUrl, {
          method: request.method,
          headers,
          redirect: "follow"
        });

        const responseHeaders = new Headers(upstream.headers);
        responseHeaders.set("Access-Control-Allow-Origin", url.origin);
        responseHeaders.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, ETag");
        responseHeaders.set("Cache-Control", "public, max-age=3600");
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: responseHeaders
        });
      } catch (error) {
        return new Response("Hugging Face proxy error: " + (error?.message || "upstream fetch failed"), {
          status: 502,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      }
    }

    return env.ASSETS.fetch(request);
  }
};