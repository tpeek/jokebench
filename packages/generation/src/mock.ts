import { Rng, type Concept, type GenerationRequest, type GenerationResult, type JokeGenerator } from "@omj/shared";

type NounCategory = "animals" | "occupations" | "household" | "places" | "transportation";

/**
 * Fills templates instead of calling a model, so the whole system can run offline and free.
 * It also misbehaves on purpose, at `faultRate`, in the ways real models do.
 */
export class MockJokeGenerator implements JokeGenerator {
  constructor(
    private readonly library: { list(category: NounCategory): readonly string[] },
    readonly id = "mock/template-v1",
    private readonly faultRate = 0.12,
  ) {}

  async generate({ spec }: GenerationRequest): Promise<GenerationResult> {
    const rng = new Rng(spec.seed ^ 0x5bd1e995);
    const candidates = Array.from({ length: spec.batchSize }, (_, i) => {
      const joke = this.joke(rng, spec.briefs[i]?.concepts[0]);
      return rng.next() < this.faultRate ? spoil(rng, joke) : joke;
    });
    const tokens = (text: string) => Math.ceil(text.length / 4);
    return {
      candidates, truncated: false, durationMs: 1, costUsd: 0,
      inputTokens: tokens(spec.turns.join("\n")),
      outputTokens: tokens(candidates.join("\n")),
    };
  }

  private joke(rng: Rng, subject?: Concept): string {
    const fill: Record<string, () => string> = {
      T: () => (subject ? nounPhrase(subject) : article(rng.pick(this.library.list("animals")))),
      A: () => article(rng.pick(this.library.list("animals"))),
      O: () => article(rng.pick(this.library.list("occupations"))),
      H: () => article(rng.pick(this.library.list("household"))),
      V: () => article(rng.pick(this.library.list("transportation"))),
      P: () => `the ${rng.pick(this.library.list("places"))}`,
      N: () => String(3 + rng.int(95)),
      D: () => rng.pick(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
    };
    const text = rng.pick(TEMPLATES).replace(/\{(\w)\}/g, (_, key: string) => fill[key]!());
    return text.replace(/(^|[.!?:]["”]? |\n|["“])([a-z])/g, (_, before: string, letter: string) => before + letter.toUpperCase());
  }
}

const article = (noun: string) => `${/^[aeiou]/i.test(noun) && !/^(uni|one|ukul)/i.test(noun) ? "an" : "a"} ${noun}`;

/** Makes a concept usable as a noun phrase: "a penguin", "the airport", "spaghetti". */
function nounPhrase({ text, category }: Concept): string {
  if (category === "animals" || category === "occupations" || category === "household" || category === "transportation") return article(text);
  if (category === "places") return `the ${text}`;
  if (category === "expressions") return `the phrase “${text}”`;
  return text;
}

function spoil(rng: Rng, joke: string): string {
  return rng.pick<(joke: string) => string>([
    () => "Why did the chicken cross the road?\nTo get to the other side.",
    () => "Why don't scientists trust atoms?\nBecause they make up everything.",
    (j) => `Sure! Here's a joke for you:\n${j}`,
    (j) => j.slice(0, Math.floor(j.length * 0.6)).trimEnd().replace(/[.!?”"]+$/, ""),
    (j) => `${j} Holy shit.`,
    (j) => `${j} That calls for a whiskey.`,
    (j) => `${j} Read more at www.example.com.`,
    () => "ha ha ha ha ha ha ha ha ha ha ha ha ha ha.",
  ])(joke);
}

const TEMPLATES = [
  "Why did {A} bring {H} to {P}?\nBecause {O} said {T} would be overdressed without one.",
  "I asked {O} what they knew about {T}.\nThey pointed at {H} and left in {V}.",
  "{O} and {A} walk into {P}. The receptionist says, “If this is about {T}, take a number.” The number is {N}.",
  "My therapist says I think about {T} too much.\nShe said it from inside {V}, next to {A}, so I have questions too.",
  "What do {T} and {H} have in common?\nNeither has ever been thanked by {O}.",
  "{A} applied for a job as {O}. The interview went well until somebody mentioned {T} and {H} fell over.",
  "Breaking news from {P}: {A} has been elected mayor. The first policy is {N} percent more {T}. Nobody asked for {H}.",
  "I tried to explain {T} to {A}. It nodded, opened {H}, and billed me for {N} minutes.",
  "Knock, knock.\nWho's there?\n{A}.\n{A} who?\n{A} who was promised {T} and has been standing outside {P} since {D}.",
  "For sale: {H}, used once, at {P}, by {A}. Reason for selling: {T}.",
  "They say nothing in life is certain except {T} and {H}. {O} told me that while looking for {V}.",
  "My neighbour replaced the front door with {H}. Now {A} visits every {D} to discuss {T}.",
  "What's the difference between {O} and {A}?\nOnly one of them gets nervous around {T}, and it keeps hiding in {P}.",
  "Day {N} at {P}: {A} still believes I am {O}. I have started giving advice about {T}.",
  "Teacher: “Use {T} in a sentence.”\nStudent: “{A} stole my homework and {T} drove the getaway {V}.”",
  "I bought {H} that promised to change my life. It did. I now live in {P} with {A}.",
  "{P} has one rule: no {T} after {N} o'clock. {O} broke it twice and blamed {H}.",
  "How many of {O}'s friends does it take to move {H}?\n{N}, plus {A} to say it looked better before.",
  "I told {O} I was afraid of {T}. They handed me {H} and whispered, “{T} is afraid of this.”",
  "{A} opened a restaurant in {P}. The only dish is {T}, and it is served in {V} by {O}.",
  "My horoscope said {D} would bring {T}. Instead it brought {A} carrying {H}, which is close enough.",
  "{H}: noun. The thing you find at {P} {N} days after {O} has sold you another one.",
  "The support group for people who overthink {T} meets every {D}. {A} runs it. Nobody is sure why there is {H}.",
  "“Doctor, I keep dreaming about {T}.”\n“That's normal.”\n“In the dream you are {A} and I am {H}.”\n“That will be {N} dollars.”",
  "I finally organised my life: {T} in one drawer, {H} in another, and {A} in charge of both.",
  "Scientists at {P} taught {A} to drive {V}. It immediately complained about {T}.",
  "Why was {H} late for work at {P}?\nIt shared {V} with {A} and they argued about {T}.",
  "My grandmother's secret to a long life is {T}, {H}, and never lending {V} to {O}.",
  "A museum has opened dedicated to {T}. The gift shop sells {H}. The guide is {A}. I have been {N} times.",
  "I entered {A} in a talent show. It came second to {O} balancing {H} on top of {T}.",
  "New this {D}: {T}, now with {N} percent less {H}! Ask {O} if {V} is right for you.",
  "{O} walked into {P} and shouted, “Who ordered {T}?” Only {A} raised a hand, and it was holding {H}.",
  "They told me to follow my dreams, so I followed {A} into {P}. We are both {O} now.",
  "The three stages of {T}: denial, {H}, and calling {O} from {V}.",
  "I asked {A} for directions to {P}. It drew me a map of {T} and signed it “{O}”.",
  "Never argue about {T} with {O}. They will bring {H}, and {H} always wins.",
];
