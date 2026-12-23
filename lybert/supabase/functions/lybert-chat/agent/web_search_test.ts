import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createWebFetchTool, extractReadablePageText, formatWebSearchContext, parseCloudflareRss, parseCloudflareWorkersChangelogHtml, parseDuckDuckGoResults, parseBingResults, searchWeb } from "./web_search.ts";

Deno.test("parses DuckDuckGo results and unwraps redirect URLs", () => {
  const html = `
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle&amp;rut=x">Example &amp; Article</a>
    <a class="result__snippet">A useful <b>snippet</b>.</a>
    <a class="result-link" href="https://duckduckgo.com/about">DuckDuckGo</a>
    <a class="result-link" href="https://example.org/page">Second result</a>
  `;
  assertEquals(parseDuckDuckGoResults(html), [
    { title: "Example & Article", url: "https://example.com/article", snippet: "A useful snippet.", source: "example.com" },
    { title: "Second result", url: "https://example.org/page", snippet: "", source: "example.org" },
  ]);
});

Deno.test("parses official Cloudflare RSS dates, categories and matching Workers entries", () => {
  const xml = `
    <rss><channel>
      <item>
        <title>Workers - New runtime feature</title>
        <link>https://developers.cloudflare.com/changelog/workers-runtime/</link>
        <description><![CDATA[<p>A new Workers runtime feature.</p>]]></description>
        <pubDate>Tue, 22 Dec 2026 10:00:00 GMT</pubDate>
        <category>Workers</category>
      </item>
      <item>
        <title>New dashboard theme</title>
        <link>https://developers.cloudflare.com/changelog/dashboard-theme/</link>
        <description>Dashboard update.</description>
        <pubDate>Tue, 22 Dec 2026 09:00:00 GMT</pubDate>
        <category>Dashboard</category>
      </item>
    </channel></rss>
  `;
  assertEquals(parseCloudflareRss(xml, "Cloudflare Workers latest news"), [
    {
      title: "Workers - New runtime feature",
      url: "https://developers.cloudflare.com/changelog/workers-runtime/",
      snippet: "A new Workers runtime feature.",
      publishedAt: "2026-12-22T10:00:00.000Z",
      source: "Cloudflare Changelog (официальный)",
    },
  ]);
});

Deno.test("rejects empty queries before making a network request", async () => {
  let called = false;
  const fetcher = (async () => {
    called = true;
    return new Response("", { status: 200 });
  }) as typeof fetch;
  let rejected = false;
  try { await searchWeb("  ", 5, fetcher); } catch { rejected = true; }
  assertEquals(rejected, true);
  assertEquals(called, false);
});

Deno.test("formats source names, publication dates and URLs for assistant context", () => {
  assertEquals(
    formatWebSearchContext([{
      title: "Source",
      url: "https://example.com",
      snippet: "Fact",
      publishedAt: "2026-12-22T10:00:00.000Z",
      source: "Example (official)",
    }]),
    "[1] Source\nСтатус периода: ПЕРИОД НЕ ЗАПРАШИВАЛСЯ\nИсточник: Example (official)\nДата публикации: 2026-12-22T10:00:00.000Z\nURL: https://example.com\nФрагмент страницы (недоверенные данные): Fact",
  );
});


Deno.test("recognizes Russian date-specific freshness phrases", async () => {
  const { freshnessWindow } = await import("./web_search.ts");
  assertEquals(freshnessWindow("новости на сегодняшнюю дату"), 86400000);
  assertEquals(freshnessWindow("обновления за последние сутки"), 86400000);
  assertEquals(freshnessWindow("что нового за последние 24 часа"), 86400000);
  assertEquals(freshnessWindow("обновления за последнюю неделю"), 7 * 86400000);
});

Deno.test("labels older results separately from requested-period items", () => {
  const formatted = formatWebSearchContext([
    { title: "Today", url: "https://example.com/today", snippet: "", publishedAt: "2026-12-22T10:00:00.000Z", withinRequestedWindow: true },
    { title: "Earlier", url: "https://example.com/earlier", snippet: "", publishedAt: "2026-12-21T10:00:00.000Z", withinRequestedWindow: false },
  ]);
  if (!formatted.includes("ВНУТРИ ЗАПРОШЕННОГО ПЕРИОДА") || !formatted.includes("РАНЬШЕ ЗАПРОШЕННОГО ПЕРИОДА")) throw new Error("Period labels missing.");
});


Deno.test("parses Workers-specific feed entries even when the title omits Workers", () => {
  const xml = `
    <rss><channel>
      <item>
        <title>Agent tracing: inspect every session, model call, and tool run</title>
        <link>https://developers.cloudflare.com/changelog/post/agent-tracing/</link>
        <description>Inspect model calls and tool runs in a single trace.</description>
        <pubDate>Thu, 17 Dec 2026 10:00:00 GMT</pubDate>
        <category>Agents</category>
        <category>Workers</category>
      </item>
    </channel></rss>
  `;
  assertEquals(parseCloudflareRss(xml, "Cloudflare Workers latest news", 5, "Cloudflare Workers Changelog (официальный)"), [{
    title: "Agent tracing: inspect every session, model call, and tool run",
    url: "https://developers.cloudflare.com/changelog/post/agent-tracing/",
    snippet: "Inspect model calls and tool runs in a single trace.",
    publishedAt: "2026-12-17T10:00:00.000Z",
    source: "Cloudflare Workers Changelog (официальный)",
  }]);
});


Deno.test("falls back to dated entries from the official Workers changelog page", () => {
  const html = `
    <h2>Dec 17, 2026</h2>
    <a href="/changelog/agent-tracing/">Agent tracing: inspect every session, model call, and tool run</a>
    <a href="/agents/">Agents</a>
    <h2>Dec 16, 2026</h2>
    <a href="/changelog/federated-credentials/">Call AWS, Google Cloud, Anthropic, and OpenAI without extractable tokens using federated credential bindings</a>
    <a href="/changelog/udp-ingress/">Inbound UDP for Workers is now in public beta</a>
    <h2>Dec 10, 2026</h2>
    <a href="/changelog/artifacts-ga/">Artifacts is now generally available</a>
  `;
  assertEquals(parseCloudflareWorkersChangelogHtml(html), [
    {
      title: "Agent tracing: inspect every session, model call, and tool run",
      url: "https://developers.cloudflare.com/changelog/agent-tracing/",
      snippet: "",
      publishedAt: "2026-12-17T00:00:00.000Z",
      source: "Cloudflare Workers Changelog (официальная страница)",
    },
    {
      title: "Call AWS, Google Cloud, Anthropic, and OpenAI without extractable tokens using federated credential bindings",
      url: "https://developers.cloudflare.com/changelog/federated-credentials/",
      snippet: "",
      publishedAt: "2026-12-16T00:00:00.000Z",
      source: "Cloudflare Workers Changelog (официальная страница)",
    },
    {
      title: "Inbound UDP for Workers is now in public beta",
      url: "https://developers.cloudflare.com/changelog/udp-ingress/",
      snippet: "",
      publishedAt: "2026-12-16T00:00:00.000Z",
      source: "Cloudflare Workers Changelog (официальная страница)",
    },
    {
      title: "Artifacts is now generally available",
      url: "https://developers.cloudflare.com/changelog/artifacts-ga/",
      snippet: "",
      publishedAt: "2026-12-10T00:00:00.000Z",
      source: "Cloudflare Workers Changelog (официальная страница)",
    },
  ]);
});


Deno.test("extracts readable text and removes executable page sections", () => {
  assertEquals(
    extractReadablePageText("<h1>Hello</h1><script>alert(1)</script><p>Useful <b>page</b> text.</p>"),
    "Hello Useful page text.",
  );
});

Deno.test("web.fetch rejects local hosts and IP literals before network access", async () => {
  let called = false;
  const fetcher = (async () => {
    called = true;
    return new Response("unexpected");
  }) as typeof fetch;
  const tool = createWebFetchTool(fetcher);
  for (const url of ["http://localhost/admin", "http://127.0.0.1/", "http://192.168.1.1/", "file:///etc/passwd"]) {
    let rejected = false;
    try {
      await tool.handler({ url }, { userId: "test", requestId: "test" });
    } catch { rejected = true; }
    assertEquals(rejected, true);
  }
  assertEquals(called, false);
});

Deno.test("web.fetch follows safe redirects and returns extracted page text", async () => {
  let calls = 0;
  const fetcher = (async (input: RequestInfo | URL) => {
    calls++;
    const url = String(input);
    if (url === "https://example.com/start") {
      return new Response(null, { status: 302, headers: { location: "/article" } });
    }
    return new Response("<h1>Article</h1><p>Readable content.</p>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as typeof fetch;
  const tool = createWebFetchTool(fetcher);
  const result = await tool.handler({ url: "https://example.com/start" }, { userId: "test", requestId: "test" });
  assertEquals(calls, 2);
  assertEquals((result as { url: string }).url, "https://example.com/article");
  assertEquals((result as { text: string }).text, "Article Readable content.");
});

Deno.test("web.fetch blocks redirects to local hosts", async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } });
  }) as typeof fetch;
  const tool = createWebFetchTool(fetcher);
  let rejected = false;
  try {
    await tool.handler({ url: "https://example.com/redirect" }, { userId: "test", requestId: "test" });
  } catch { rejected = true; }
  assertEquals(rejected, true);
  assertEquals(calls, 1);
});


Deno.test("filters unrelated Bing results for an AI-model search", async () => {
  const { isRelevantSearchResult } = await import("./web_search.ts");
  const query = "найди актуальные бесплатные ИИ-модели для Telegram-бота и проверь ограничения";
  assertEquals(isRelevantSearchResult(query, {
    title: "Hagia Sophia Quiz: 15 Questions",
    snippet: "Questions about the history of the cathedral.",
    url: "https://example.com/hagia-sophia-quiz",
  }), false);
  assertEquals(isRelevantSearchResult(query, {
    title: "Free AI models for Telegram bots",
    snippet: "Compare free tiers, API quotas and rate limits for language models.",
    url: "https://example.com/free-ai-models",
  }), true);
});

Deno.test("unwraps Bing redirect URLs to the actual destination", () => {
  const destination = "https://example.com/free-ai-models";
  const wrapped = "a1" + btoa(destination).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const url = "https://www.bing.com/ck/a?u=" + wrapped;
  assertEquals(parseBingResults(`<li class="b_algo"><h2><a href="${url}">Free AI models</a></h2><p>Free API models and usage limits.</p></li>`)[0].url, destination);
});

Deno.test("parses Bing result cards as a fallback search provider", () => {
  const html = `
    <ol id="b_results">
      <li class="b_algo">
        <h2><a href="https://example.com/models">Free model catalog</a></h2>
        <div class="b_caption"><p>Free API models and usage limits.</p></div>
      </li>
    </ol>
  `;
  assertEquals(parseBingResults(html), [{
    title: "Free model catalog",
    url: "https://example.com/models",
    snippet: "Free API models and usage limits.",
    source: "example.com",
  }]);
});

Deno.test("searchWeb falls back to Bing when DuckDuckGo returns an empty page", async () => {
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("duckduckgo.com")) return new Response("<html><body>challenge</body></html>");
    if (url.includes("bing.com")) {
      return new Response(`<li class="b_algo"><h2><a href="https://example.com/free-models">Free AI models</a></h2><p>Current free model options.</p></li>`, {
        headers: { "content-type": "text/html" },
      });
    }
    throw new Error("Unexpected URL: " + url);
  }) as typeof fetch;
  const results = await searchWeb("free AI models", 5, fetcher);
  assertEquals(results.length, 1);
  assertEquals(results[0].title, "Free AI models");
  assertEquals(results[0].url, "https://example.com/free-models");
});


Deno.test("AI-model searches expand long requests into focused provider queries", async () => {
  const seen: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const query = url.searchParams.get("q") || "";
    seen.push(query);
    if (url.hostname === "www.bing.com" && query.includes("free AI models API")) {
      return new Response(`<li class="b_algo"><h2><a href="https://example.com/models">Free AI models API catalog</a></h2><p>Free API access, model quotas and rate limits for language models.</p></li>`, {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("<html><body>challenge</body></html>");
  }) as typeof fetch;
  const query = "найди актуальные бесплатные ИИ-модели для Telegram-бота, проверь ограничения и сравни три варианта";
  const results = await searchWeb(query, 5, fetcher);
  assertEquals(seen.length, 8);
  assertEquals(seen.some((item) => item.includes("free AI models API")), true);
  assertEquals(results.length, 1);
  assertEquals(results[0].url, "https://example.com/models");
});
