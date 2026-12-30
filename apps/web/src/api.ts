import type { JokeBench, PublicJoke, RandomResponse, ReportReason, StatsResponse, TopResponse, VoteValue } from "@omj/shared";
import { staticSource } from "./static.ts";

/**
 * Off for GitHub Pages. Building with VITE_API=1 switches on the version with vote counts and
 * reports, which needs the server in apps/api. The likes and dislikes on the real site are in votes.ts.
 */
export const LIVE = import.meta.env.VITE_API === "1";

async function request<T>(url: string, body?: unknown): Promise<T> {
  const init = body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new Error("Can't load this right now. Check your connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw new Error(data?.error ?? "Something went wrong. Try again in a moment.");
  return data as T;
}

const live = {
  random: (exclude: number[]) => request<RandomResponse>(`/api/jokes/random${exclude.length ? `?exclude=${exclude.join(",")}` : ""}`),
  joke: (id: number) => request<PublicJoke>(`/api/jokes/${id}`),
  best: async (): Promise<PublicJoke[]> => (await request<TopResponse>("/api/jokes/top")).jokes.map((joke) => ({ ...joke, myVote: 0 })),
  stats: () => request<StatsResponse>("/api/stats"),
  bench: () => request<JokeBench>("/data/jokebench.json"),
};

export const api = {
  ...(LIVE ? live : staticSource((path) => request(`/data/${path}`))),
  vote: (id: number, value: VoteValue) => request<PublicJoke>(`/api/jokes/${id}/vote`, { value }),
  report: (id: number, reason: ReportReason) => request<{ ok: true }>(`/api/jokes/${id}/report`, { reason }),
};
