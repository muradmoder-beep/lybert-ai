import { unzipSync, strFromU8 } from "npm:fflate@0.8.2";

export type SupportedDocument = { text: string; mimeType: string; fileName: string };

export function extractTextDocument(input: { base64: string; mimeType: string; fileName: string }): SupportedDocument {
  const { base64, mimeType, fileName } = input;
  if (typeof base64 !== "string" || base64.length > 7_000_000) throw new Error("Файл слишком большой. Максимум 5 МБ.");
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (bytes.length > 5 * 1024 * 1024) throw new Error("Файл слишком большой. Максимум 5 МБ.");
  if (mimeType === "text/plain" || /\.txt$/i.test(fileName)) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\0/g, "").trim();
    if (!text) throw new Error("В TXT-файле нет текста.");
    return { text: text.slice(0, 40_000), mimeType: "text/plain", fileName };
  }
  if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || /\.docx$/i.test(fileName)) {
    const archive = unzipSync(bytes, { filter: (file) => file.name === "word/document.xml" });
    const documentXml = archive["word/document.xml"];
    if (!documentXml) throw new Error("Не удалось прочитать содержимое DOCX.");
    const xml = strFromU8(documentXml);
    const text = xml.replace(/<w:tab\b[^>]*\/>/g, "\t").replace(/<w:br\b[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\s+/g, " ").trim();
    if (!text) throw new Error("В DOCX-файле не найден текст.");
    return { text: text.slice(0, 40_000), mimeType: "text/plain", fileName };
  }
  if (mimeType === "application/pdf" || /\.pdf$/i.test(fileName)) return { text: "", mimeType: "application/pdf", fileName };
  throw new Error("Поддерживаются только TXT, PDF и DOCX.");
}
