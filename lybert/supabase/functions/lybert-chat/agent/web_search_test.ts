import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { formatWebSearchContext, parseCloudflareRss, parseCloudflareWorkersChangelogHtml, parseDuckDuckGoResults, searchWeb } from "./web_search.ts";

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
      snippet: "Agents",
      publishedAt: "2026-12-17T00:00:00.000Z",
      source: "Cloudflare Workers Changelog (официальная страница)",
    },
    {
      title: "Call AWS, Google Cloud, Anthropic, and OpenAI without extractable tokens using federated credential bindings",
      url: "https://developers.cloudflare.com/changelog/federated-credentials/",
      snippet: "Inbound UDP for Workers is now in public beta Agents",
      publishedAt: "2026-12-16T00:00:00.000Z",
      source: "Cloudflare Workers Changelog (официальная страница)",
    },
    {
      title: "Inbound UDP for Workers is now in public beta",
      url: "https://developers.cloudflare.com/changelog/udp-ingress/",
      snippet: "Agents",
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
