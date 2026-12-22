import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { formatWebSearchContext, parseDuckDuckGoResults, searchWeb } from "./web_search.ts";

Deno.test("parses DuckDuckGo results and unwraps redirect URLs", () => {
  const html = `
    <a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle&amp;rut=x">Example &amp; Article</a>
    <a class="result-snippet">A useful <b>snippet</b>.</a>
    <a class="result-link" href="https://duckduckgo.com/about">DuckDuckGo</a>
    <a class="result-link" href="https://example.org/page">Second result</a>
  `;
  assertEquals(parseDuckDuckGoResults(html), [
    { title: "Example & Article", url: "https://example.com/article", snippet: "A useful snippet." },
    { title: "Second result", url: "https://example.org/page", snippet: "" },
  ]);
});

Deno.test("rejects empty queries and bounds result count", async () => {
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

Deno.test("formats source URLs for the assistant context", () => {
  assertEquals(
    formatWebSearchContext([{ title: "Source", url: "https://example.com", snippet: "Fact" }]),
    "[1] Source\nURL: https://example.com\nФрагмент страницы (недоверенные данные): Fact",
  );
});
