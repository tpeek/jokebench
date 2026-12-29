import { CHUNK_SIZE, type BestJokes, type JokeBench, type JokeChunk, type Manifest, type PublicJoke, type RandomResponse, type StatsResponse } from "@omj/shared";

/** How often a joke comes from the highest rated ones. The rest are drawn evenly from them all. */
const BEST_SHARE = 0.5;

type Fetch = (path: string) => Promise<unknown>;

/** Reads jokes from plain files, so the site needs no server. See apps/generator/src/site.ts. */
export function staticSource(fetchJson: Fetch, random: () => number = Math.random) {
  const loaded = new Map<string, Promise<unknown>>();
  const read = <T>(path: string): Promise<T> => {
    let file = loaded.get(path);
    if (!file) {
      file = fetchJson(path);
      loaded.set(path, file);
      file.catch(() => loaded.delete(path));
    }
    return file as Promise<T>;
  };
  const find = async (id: number): Promise<PublicJoke | null> => {
    const chunk = await read<JokeChunk>(`jokes/${Math.floor((id - 1) / CHUNK_SIZE)}.json`);
    const entry = chunk.find(([jokeId]) => jokeId === id);
    return entry ? toJoke(entry) : null;
  };
  const toJoke = ([id, text]: JokeChunk[number]): PublicJoke => ({ id, text, category: "", likes: 0, dislikes: 0, myVote: 0 });
  const best = async () => (await read<BestJokes>("best.json")).map(toJoke);

  return {
    async random(exclude: number[]): Promise<RandomResponse> {
      const { lastId, ...site } = await read<Manifest>("manifest.json");
      if (site.published === 0) return { joke: null, ...site };
      // Drawing ids until one is there gives every joke the same chance. Gaps are rare.
      const skip = new Set(exclude);
      if (random() < BEST_SHARE) {
        const unseen = (await best()).filter(({ id }) => !skip.has(id));
        if (unseen.length > 0) return { joke: unseen[Math.floor(random() * unseen.length)]!, ...site };
      }
      for (let tries = 0; tries < 500; tries++) {
        const id = 1 + Math.floor(random() * lastId);
        if (skip.has(id) && tries < 400) continue;
        const joke = await find(id);
        if (joke) return { joke, ...site };
      }
      throw new Error("No joke could be found. Try again.");
    },
    async joke(id: number): Promise<PublicJoke> {
      const { lastId } = await read<Manifest>("manifest.json");
      const joke = id >= 1 && id <= lastId ? await find(id) : null;
      if (!joke) throw new Error("That joke isn't here any more.");
      return joke;
    },
    best,
    stats: () => read<StatsResponse>("stats.json"),
    bench: () => read<JokeBench>("jokebench.json"),
  };
}
