export const GOAL = 1_000_000;

/** Publishing past one of these needs an operator to raise `approvedMilestone`. */
export const MILESTONES = [100, 1_000, 10_000, 50_000, 100_000, 250_000, 500_000, 1_000_000] as const;

export const CATEGORIES = [
  "animals", "occupations", "household", "foods", "science", "technology", "hobbies", "sports",
  "transportation", "places", "activities", "situations", "emotions", "abstract", "expressions",
] as const;

export const TECHNIQUES = [
  "pun", "wordplay", "misdirection", "absurdism", "deadpan", "personification", "exaggeration",
  "understatement", "anticlimax", "rule of three", "literal interpretation", "reversal",
  "observational humor", "incongruity", "self-reference", "unexpected comparison", "irony",
  "parody of everyday situations", "malapropism", "nonsense humor",
] as const;

export const FORMATS = [
  "question and answer", "one-liner", "short dialogue", "two-sentence joke", "setup and punchline",
  "short anecdote", "knock-knock joke", "three-part joke", "fake definition", "fake advertisement",
  "unexpected observation",
] as const;

export const STRATEGIES = [
  "generic", "single_concept", "dual_concept", "concept_setting", "concept_technique",
  "multiple_constraints", "punchline_first", "setup_competition", "concept_collision",
  "familiar_situation", "rewriting",
] as const;

export type Category = (typeof CATEGORIES)[number];
export type Technique = (typeof TECHNIQUES)[number];
export type Format = (typeof FORMATS)[number];
export type Strategy = (typeof STRATEGIES)[number];
