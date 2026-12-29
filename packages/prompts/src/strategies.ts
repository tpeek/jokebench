import { CATEGORIES, FORMATS, TECHNIQUES, Rng, hash32, type JokeBrief, type PromptSpec, type Strategy } from "@omj/shared";
import type { ConceptLibrary } from "./library.ts";

/** Replaced with the model's previous answer in a multi-turn prompt. */
export const PREVIOUS = "{{previous}}";

export interface BuildOptions {
  strategy: Strategy;
  seed: number;
  batchSize: number;
  library: ConceptLibrary;
  /** An unpublished candidate for the rewriting strategy to improve. */
  rewriteSource?: string;
}

interface Draft extends Partial<JokeBrief> {
  template: string;
  /** Lines that say what the joke is about. */
  brief: string[];
  /** Questions to ask before the final request. */
  before?: string[];
}

const NOT_PLACES = CATEGORIES.filter((c) => c !== "places");
// Categories that share little ground with each other, for concept collisions.
const CONCRETE = ["animals", "foods", "household", "transportation", "occupations"] as const;
const LOFTY = ["science", "abstract", "emotions", "technology", "situations"] as const;

type Builder = (rng: Rng, library: ConceptLibrary, source?: string) => Draft;

const builders: Record<Strategy, Builder> = {
  generic: () => ({ template: "generic", brief: [] }),

  single_concept: (rng, library) => {
    const subject = library.pick(rng);
    return { template: "single", concepts: [subject], brief: [`Subject: ${subject.text}`] };
  },

  dual_concept: (rng, library) => {
    const a = library.pick(rng);
    const b = library.pick(rng, CATEGORIES, [a]);
    return { template: "dual", concepts: [a, b], brief: [`Subject: ${a.text}`, `Secondary subject: ${b.text}`] };
  },

  concept_setting: (rng, library) => {
    const subject = library.pick(rng, NOT_PLACES);
    const setting = rng.pick(library.list("places"));
    return { template: "setting", concepts: [subject], setting, brief: [`Subject: ${subject.text}`, `Setting: ${setting}`] };
  },

  concept_technique: (rng, library) => {
    const subject = library.pick(rng);
    const technique = rng.pick(TECHNIQUES);
    return { template: "technique", concepts: [subject], technique, brief: [`Subject: ${subject.text}`, `Comedy technique: ${technique}`] };
  },

  multiple_constraints: (rng, library) => {
    const a = library.pick(rng, NOT_PLACES);
    const b = library.pick(rng, NOT_PLACES, [a]);
    const setting = rng.pick(library.list("places"));
    const technique = rng.pick(TECHNIQUES);
    const format = rng.pick(FORMATS);
    return {
      template: "constraints", concepts: [a, b], setting, technique, format,
      brief: [`Subject: ${a.text}`, `Secondary subject: ${b.text}`, `Setting: ${setting}`, `Comedy technique: ${technique}`, `Format: ${format}`],
    };
  },

  punchline_first: (rng, library) => {
    const subject = library.pick(rng);
    return {
      template: "punchline-first", concepts: [subject], brief: [`Subject: ${subject.text}`],
      before: [`Write one surprising, family-friendly punchline that could end a joke about this subject: ${subject.text}\nReturn only the punchline.`],
    };
  },

  setup_competition: (rng, library) => {
    const subject = library.pick(rng);
    return {
      template: "setup-competition", concepts: [subject], brief: [`Subject: ${subject.text}`],
      before: [`Write one short joke setup about this subject: ${subject.text}\nThen write five very different family-friendly punchlines for it, one per line.`],
    };
  },

  concept_collision: (rng, library) => {
    const a = library.pick(rng, CONCRETE);
    const b = library.pick(rng, LOFTY);
    return {
      template: "collision", concepts: [a, b],
      brief: [`Find an unexpected connection between these two unrelated ideas: ${a.text}, and ${b.text}.`],
    };
  },

  familiar_situation: (rng, library) => {
    const activity = library.pick(rng, ["activities"]);
    const mood = rng.pick(library.list("emotions"));
    return {
      template: "familiar", concepts: [activity],
      brief: [`Everyday situation: ${activity.text}`, `Mood: ${mood}`, "Find what is funny about it that people recognise but rarely say."],
    };
  },

  rewriting: (rng, library, source) =>
    source
      ? { template: "rewrite", brief: ["Use this draft as a starting point. Keep its idea, but give it a fresh setup and a stronger punchline.", `Draft: ${JSON.stringify(source)}`] }
      : builders.single_concept(rng, library),
};

/** Builds a prompt. The same options always give the same result. */
export function buildPrompt({ strategy, seed, batchSize, library, rewriteSource }: BuildOptions): PromptSpec {
  // Every joke in a batch gets a brief of its own. Sharing one gave five jokes about one peacock.
  const drafts = Array.from({ length: batchSize }, (_, i) => builders[strategy](new Rng(i === 0 ? seed : hash32(`${seed}:${i}`)), library, rewriteSource));
  return {
    seed, strategy, batchSize,
    template: `${drafts[0]!.template}@2`,
    briefs: drafts.map(({ concepts = [], setting, technique, format }) => ({ concepts, setting, technique, format })),
    turns: [...(drafts[0]!.before ?? []), finalTurn(drafts)],
  };
}

const CRAFT = `What makes it work:
- The setup leads the listener one way and the last few words turn it another way. End on the turn, with nothing after it.
- Keep it under 40 words. Cut every word the turn does not need.
- A pleasant observation or a little story with no turn is not a joke.
- The brief is a starting point. Drop any part of it that gets in the way of a good joke.`;

function finalTurn(drafts: Draft[]): string {
  const draft = drafts[0]!;
  const batchSize = drafts.length;
  const opening = {
    "punchline-first": `Here is a punchline idea:\n${PREVIOUS}\n\nWrite one short, original, family-friendly joke that ends with it.`,
    "setup-competition": `Here are a setup and several punchlines:\n${PREVIOUS}\n\nPick the funniest punchline and write it up as one short, family-friendly joke.`,
  }[draft.template];
  const ask = opening ?? (batchSize === 1 ? "Write one short, original, family-friendly joke." : `Write ${batchSize} short, original, family-friendly jokes${draft.brief.length ? ", one for each brief below and in the same order" : ", each with a different idea"}.`);
  const output =
    batchSize === 1
      ? "Return only the joke."
      : `Return only JSON in this form: {"jokes": ["first joke", "second joke"]}. Include exactly ${batchSize}.`;
  const brief = batchSize === 1 ? draft.brief.join("\n") : drafts.filter((d) => d.brief.length).map((d, i) => `Brief ${i + 1}\n${d.brief.join("\n")}`).join("\n\n");
  return [ask, brief, CRAFT, `Avoid familiar or commonly repeated jokes.\nDo not explain the joke.\n${output}`].filter(Boolean).join("\n\n");
}

/** Multi-turn strategies settle on a single joke, so they always run one at a time. */
export function effectiveBatchSize(strategy: Strategy, batchSize: number): number {
  return strategy === "punchline_first" || strategy === "setup_competition" || strategy === "rewriting" ? 1 : batchSize;
}
