import type { ReportReason, VoteValue } from "@omj/shared";

/**
 * Where likes, dislikes and reports are sent. On this computer the website's own server saves them; elsewhere it is the address in
 * VITE_VOTES_URL when the site was built. Without one the buttons are not shown.
 */
export const VOTES_URL: string = import.meta.env.VITE_VOTES_URL || (["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) ? "/vote" : "");

const VISITOR_KEY = "visitor";
const VOTES_KEY = "votes";
let visitor = "";
let votes: Record<string, VoteValue> | undefined;

/** A random id, so that changing a vote replaces it. It says nothing about the person. */
function visitorId(): string {
  try { visitor ||= localStorage.getItem(VISITOR_KEY) ?? ""; } catch { /* Storage is switched off: the id lasts until the page is closed. */ }
  if (!visitor) {
    visitor = crypto.randomUUID();
    try { localStorage.setItem(VISITOR_KEY, visitor); } catch { /* As above. */ }
  }
  return visitor;
}

function myVotes(): Record<string, VoteValue> {
  if (!votes) {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(VOTES_KEY) ?? "{}");
      votes = stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, VoteValue>) : {};
    } catch { votes = {}; }
  }
  return votes;
}

export const myVote = (joke: number): VoteValue => {
  const vote = myVotes()[joke];
  return vote === 1 || vote === -1 ? vote : 0;
};

async function send(body: { joke: number; value: VoteValue } | { joke: number; report: ReportReason }): Promise<void> {
  let response: Response;
  try {
    response = await fetch(VOTES_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, visitor: visitorId() }), signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new Error("Check your connection and try again.");
  }
  if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? "Try again in a moment.");
}

export async function sendVote(joke: number, value: VoteValue): Promise<void> {
  await send({ joke, value });
  const mine = myVotes();
  if (value === 0) delete mine[joke]; else mine[joke] = value;
  try { localStorage.setItem(VOTES_KEY, JSON.stringify(mine)); } catch { /* The vote is saved; this browser just won't show it later. */ }
}

export const sendReport = (joke: number, report: ReportReason) => send({ joke, report });
