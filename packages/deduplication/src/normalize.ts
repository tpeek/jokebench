import { createHash } from "node:crypto";
import { hash32 } from "@omj/shared";

const PREFIX = /^(?:(?:sure|certainly|of course|absolutely|okay|ok)[!,.]*\s+)?(?:here(?:'s| is| are)\b[^\n:]{0,60}:\s*|joke(?:\s+#?\d+)?:\s*)/i;

/** Tidies model output for display without changing its wording. */
export function cleanDisplayText(raw: string): string {
  let text = raw
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, " ")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  text = text.replace(/^(?:\d{1,3}[.)]|[-*•])\s+/, "").replace(PREFIX, "");
  text = text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^(?:setup|question|q)\s*:\s*/i, "").replace(/\n(?:punchline|answer|a)\s*:\s*/gi, "\n").trim();
  const quoted = /^["“]([^"“”]+)["”]$/.exec(text);
  return (quoted ? quoted[1]! : text).trim();
}

/** The form used for comparison: lower case words separated by single spaces. */
export function normalizeForComparison(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’‘`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function textHash(text: string): string {
  return createHash("sha256").update(normalizeForComparison(text)).digest("hex");
}

/** Best guess at the punchline: the last line, else what follows a question, else the last sentence. */
export function punchlineOf(text: string): string {
  const lines = text.split("\n").filter(Boolean);
  if (lines.length > 1) return lines.at(-1)!;
  const question = /\?["”]?\s+(.+)$/s.exec(text);
  if (question) return question[1]!;
  return text.split(/(?<=[.!?]["”]?)\s+/).at(-1)!;
}

/** Key for "same punchline, different setup", or null if the punchline is too short to be telling. */
export function punchlineKey(text: string): number | null {
  const words = normalizeForComparison(punchlineOf(text)).replace(/^(because|it was|they were|so|to) /, "").split(" ");
  return words.length >= 4 ? hash32(words.join(" ")) : null;
}
