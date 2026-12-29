import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CATEGORIES, type Category, type Concept, type Rng } from "@omj/shared";

const DIRECTORY = fileURLToPath(new URL("../../../data/concepts/", import.meta.url));

export class ConceptLibrary {
  readonly size: number;
  constructor(private readonly byCategory: Record<Category, string[]>) {
    this.size = Object.values(byCategory).reduce((n, list) => n + list.length, 0);
  }

  /** Reads data/concepts/<category>.txt, one concept per line. */
  static load(directory = DIRECTORY): ConceptLibrary {
    const read = (category: Category) => [
      ...new Set(readFileSync(`${directory}${category}.txt`, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)),
    ];
    return new ConceptLibrary(Object.fromEntries(CATEGORIES.map((c) => [c, read(c)])) as Record<Category, string[]>);
  }

  list(category: Category): readonly string[] {
    return this.byCategory[category];
  }

  /** Picks a category first, so a longer list does not crowd out a shorter one. */
  pick(rng: Rng, categories: readonly Category[] = CATEGORIES, exclude: readonly Concept[] = []): Concept {
    const usable = categories.filter((c) => !exclude.some((e) => e.category === c));
    const category = rng.pick(usable.length ? usable : categories);
    return { category, text: rng.pick(this.byCategory[category]) };
  }
}
