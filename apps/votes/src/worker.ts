// The vote service on Cloudflare. Settings are in ../wrangler.jsonc.
import { handleVote, type VoteDatabase } from "./vote.ts";

interface Env {
  DB: VoteDatabase;
  LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  SITE: string;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleVote(request, {
      db: env.DB,
      allowed: (origin) => origin === env.SITE,
      // The address is only used to count recent votes. It is not saved.
      withinLimit: async () => (await env.LIMIT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" })).success,
    });
  },
};
