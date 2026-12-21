// Setup credential is stored only as a Cloudflare Worker secret.

const SUPABASE_FUNCTION = "https://hglvrvfffgjnffiwtidv.supabase.co/functions/v1/lybert-chat";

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

  const update = await request.json();
  const message = update?.message;
  const chatId = message?.chat?.id;
  const text = message?.text?.trim();
  if (!chatId || !text) return new Response("ok");

  if (text === "/start") {
    await telegram(token, "sendMessage", {
      chat_id: chatId,
      text: "Привет! Я LYBERT AI. Напиши мне сообщение — и я отвечу."
    });
    return new Response("ok");
  }

  if (text === "/new") {
    try {
      const reset = await fetch(SUPABASE_FUNCTION, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${env.LYBERT_INTERNAL_SECRET || token}` },
        body: JSON.stringify({ action: "new", chat_id: chatId })
      });
      const result = await reset.json();
      await telegram(token, "sendMessage", {
        chat_id: chatId,
        text: reset.ok && result?.text ? result.text : (result?.error || "Не удалось начать новый диалог.")
      });
    } catch {
      await telegram(token, "sendMessage", { chat_id: chatId, text: "Не удалось начать новый диалог. Попробуй позже." });
    }
    return new Response("ok");
  }

  try {
    const aiResponse = await fetch(SUPABASE_FUNCTION, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${env.LYBERT_INTERNAL_SECRET || token}`
      },
      body: JSON.stringify({
        chat_id: chatId,
        username: message.from?.username || null,
        first_name: message.from?.first_name || null,
        last_name: message.from?.last_name || null,
        message: text.slice(0, 12000)
      })
    });
    const result = await aiResponse.json();
    const answer = aiResponse.ok && result?.text
      ? result.text
      : (result?.error || "Не получилось получить ответ. Попробуй ещё раз.");
    await telegram(token, "sendMessage", {
      chat_id: chatId,
      text: String(answer).slice(0, 4000)
    });
  } catch {
    await telegram(token, "sendMessage", {
      chat_id: chatId,
      text: "Сейчас не удалось связаться с LYBERT AI. Попробуй чуть позже."
    });
  }
  return new Response("ok");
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
      } catch {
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