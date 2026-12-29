import { z } from "zod";
import type { GenerationRequest, GenerationResult, JokeGenerator } from "@omj/shared";
import type { ChatClient, ChatMessage } from "./chat.ts";

const SYSTEM =
  "You write short, original jokes for a website that people of every age read. Keep everything family-friendly: no profanity, sexual content, slurs, cruelty or graphic violence. Never mock a group of people.";

const jokesSchema = (n: number) => ({
  name: "jokes",
  schema: {
    type: "object",
    properties: { jokes: { type: "array", items: { type: "string" }, minItems: n, maxItems: n } },
    required: ["jokes"],
    additionalProperties: false,
  },
});

/** Generates jokes with any chat model. */
export class LlmJokeGenerator implements JokeGenerator {
  readonly id: string;
  constructor(private readonly client: ChatClient) {
    this.id = client.id;
  }

  async generate({ spec, temperature, maxTokens, signal }: GenerationRequest): Promise<GenerationResult> {
    const result: GenerationResult = { candidates: [], truncated: false, durationMs: 0, costUsd: 0 };
    let previous = "";
    let answer = "";
    for (const [i, turn] of spec.turns.entries()) {
      const last = i === spec.turns.length - 1;
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM },
        // A replacer function, because model output may contain replacement patterns such as "$&".
        { role: "user", content: turn.replace("{{previous}}", () => previous) },
      ];
      const response = await this.client.chat({
        messages, temperature, signal, seed: spec.seed,
        maxTokens: last ? maxTokens * spec.batchSize : maxTokens,
        jsonSchema: last && spec.batchSize > 1 ? jokesSchema(spec.batchSize) : undefined,
      });
      answer = response.text;
      previous = answer.trim().slice(0, 2_000);
      result.truncated = response.truncated;
      result.durationMs += response.durationMs;
      result.costUsd += response.costUsd;
      if (response.inputTokens !== undefined) result.inputTokens = (result.inputTokens ?? 0) + response.inputTokens;
      if (response.outputTokens !== undefined) result.outputTokens = (result.outputTokens ?? 0) + response.outputTokens;
    }
    result.candidates = parseCandidates(answer, spec.batchSize);
    return result;
  }
}

const listSchema = z.union([z.object({ jokes: z.array(z.string()) }).transform((o) => o.jokes), z.array(z.string())]);

/** Splits a model's answer into jokes: JSON if it is valid JSON, otherwise a numbered or blank-line separated list. */
export function parseCandidates(text: string, batchSize: number): string[] {
  const body = text.trim().replace(/^```\w*\s*\n?|\n?```$/g, "").trim();
  if (!body) return [];
  const from = body.search(/[[{]/);
  if (from >= 0) {
    try {
      const parsed = listSchema.safeParse(JSON.parse(body.slice(from, Math.max(body.lastIndexOf("}"), body.lastIndexOf("]")) + 1)));
      if (parsed.success) return parsed.data.map((j) => j.trim()).filter(Boolean);
    } catch {
      // Not JSON after all.
    }
  }
  if (batchSize === 1) return [body];
  const numbered = body.split(/^\s*(?:\d{1,2}[.)]|[-*•])\s+/m).slice(1);
  return (numbered.length > 1 ? numbered : body.split(/\n\s*\n/)).map((j) => j.trim()).filter(Boolean);
}
