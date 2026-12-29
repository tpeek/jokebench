import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from "obscenity";
import type { ModerationVerdict, Moderator } from "./types.ts";

const dataset = englishDataset.build();
const profanity = new RegExpMatcher({
  ...dataset,
  // Innocent words the dataset trips over.
  whitelistedTerms: [...(dataset.whitelistedTerms ?? []), "cockpit", "shiitake", "pussycat", "pussy willow"],
  ...englishRecommendedTransformers,
});

const PERSONAL_DATA: [string, RegExp][] = [
  ["email address", /[\w.+-]+@[\w-]+\.[a-z]{2,}/i],
  ["phone number", /(?:\+?\d{1,3}[ .-])?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/],
  ["identity number", /\b\d{3}-\d{2}-\d{4}\b/],
  ["card number", /\b(?:\d[ -]?){15}\d\b/],
];

// Words that are often fine ("killed time", "shot hoops") but deserve a closer look.
const SENSITIVE =
  /\b(suicid\w*|self[- ]harm|murder\w*|rape\w*|rapist|porn\w*|sex(?:y|ual\w*)?|naked|nude|orgasm\w*|genital\w*|heroin|cocaine|meth|terroris\w*|genocide|holocaust|nazi\w*|lynch\w*|molest\w*|pedo\w*|behead\w*|dismember\w*|stripper\w*|condom\w*)\b/i;

/**
 * The free first pass. It rejects clear problems and flags words that depend on context.
 * "safe" here only means nothing obvious was found; the classifier still has to agree.
 */
export function screenLocally(joke: string): ModerationVerdict {
  for (const [name, pattern] of PERSONAL_DATA) if (pattern.test(joke)) return { decision: "unsafe", reason: `contains a ${name}` };
  if (profanity.hasMatch(joke)) return { decision: "unsafe", reason: "profanity or slur" };
  const sensitive = SENSITIVE.exec(joke);
  if (sensitive) return { decision: "uncertain", reason: `sensitive word: ${sensitive[0].toLowerCase()}` };
  return { decision: "safe", reason: "local screen" };
}

/** Stands in for the classifier in tests and mock runs. It has no judgement of its own. */
export class MockModerator implements Moderator {
  readonly id = "mock/moderator";
  async moderate(jokes: string[]): Promise<ModerationVerdict[]> {
    return jokes.map((joke) => (/\bwhiske?y\b/i.test(joke) ? { decision: "uncertain", reason: "alcohol" } : { decision: "safe", reason: "mock" }));
  }
}
