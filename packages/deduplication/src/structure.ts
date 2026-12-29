import { normalizeForComparison } from "./normalize.ts";

export interface StructureLimits {
  minWords: number;
  maxChars: number;
  /** Share of different words below which a text counts as repetitive. */
  minUniqueWordRatio: number;
}
export const DEFAULT_LIMITS: StructureLimits = { minWords: 5, maxChars: 600, minUniqueWordRatio: 0.4 };

const COMMENTARY =
  /\b(as an ai|language model|i (?:can't|cannot|can not) (?:help|assist|fulfil)|hope (?:that|this|you)\b.*\b(?:laugh|smile|like|enjoy)|here(?:'s| is| are) (?:a|an|another|your|some|the)\b.{0,40}\bjokes?\b|let me know if|this joke (?:plays|works|is)|the (?:joke|humou?r) (?:here )?(?:is|comes|lies|plays)|would you like (?:another|more)|explanation:)/i;
const PROMPT_ECHO = /\b(comedy technique|secondary subject|subject|setting|format|everyday situation|draft|brief \d+)\s*:|family-friendly joke|return only|commonly repeated jokes/i;
const LINK = /https?:\/\/|www\.|\b[\w-]+\.(?:com|net|org|io|co)\b|\b(?:subscribe|follow us|promo code|click here)\b/i;
const MARKUP = /```|<\/?[a-z][^>]*>|^[[{]|"jokes"\s*:|^#{1,6} |\{\{|\}\}|\[(?:insert|your|name)\b/im;
const COMMON_ENGLISH = new Set(
  "a about all an and any are as at be because but by can did do for from get has have he her his how i if in into is it its just me my no not of on one or our out said say she so that the their them then there they this to up us was we were what when where which who why will with would you your".split(" "),
);

/** Returns why a candidate is not a usable joke, or null if it looks fine. */
export function structuralProblem(text: string, limits: StructureLimits = DEFAULT_LIMITS): string | null {
  if (!text.trim()) return "empty";
  if (text.length > limits.maxChars) return "too long";
  const words = normalizeForComparison(text).split(" ").filter(Boolean);
  if (words.length < limits.minWords) return "too short";
  if (LINK.test(text)) return "link or promotion";
  if (MARKUP.test(text)) return "markup";
  if (PROMPT_ECHO.test(text)) return "repeats the prompt";
  if (COMMENTARY.test(text)) return "commentary";
  if (!/[.!?…]["”’')\]]*(?:\s*\p{Extended_Pictographic}\uFE0F?)*$/u.test(text)) return "incomplete";
  if (words.length >= 10 && new Set(words).size / words.length < limits.minUniqueWordRatio) return "repetitive";
  const letters = text.match(/\p{L}/gu) ?? [];
  const latin = text.match(/\p{Script=Latin}/gu) ?? [];
  if (latin.length < letters.length * 0.9 || (words.length >= 8 && !words.some((w) => COMMON_ENGLISH.has(w)))) return "not English";
  return null;
}
