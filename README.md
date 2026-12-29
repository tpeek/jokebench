# AI Jokes

Ranks AI models by how funny their jokes are, and publishes over a million family-friendly jokes
written by AI. This is the website and the machinery that writes the jokes, throws out the bad and repeated ones, and publishes the rest without anyone watching.

The website is static: plain files served by GitHub Pages at jokes.tylerpeek.com. Jokes are
generated on a computer you control, written out as small JSON files, committed, and deployed.

## Adding jokes from a model

```bash
npm run new-jokes -- --model mistralai/mistral-5-flash --jokes 1000 --usd 0.50
```

Writes the jokes with a model on OpenRouter, leaves out copies, unsuitable jokes and ones that already exist, rates the rest and
adds them. `--usd` is the most it may cost. `--stop-before-adding` lets you read the best ones first. If it stops, run it again
and it carries on.

It needs keys for OpenRouter and Jev, the Claude command line tool, and files that are not in this repository: the joke
collection and a list of known jokes to compare with.

## Quick start

Needs Node 22.13 or later.

```bash
npm install
npm run generate -- --count 200     # template test jokes: no AI model, free, instant
npm run site:data                   # write them to apps/web/public/data
npm run dev                         # http://localhost:5173
```

The default configuration, `config/mock.json`, fills in templates instead of calling a model, so
the whole pipeline can be tried offline. The site labels such jokes as test data.

## Generating real jokes

| Config | Model | Cost | Notes |
|---|---|---|---|
| `config/home.json` | `config/ollama.json` with the judge on another computer: copy that file and set `humor` to the model and its `baseUrl` | Free | Not committed, since it holds a home network address. |
| `config/claude.json` | Claude Haiku through the `claude` command line | Counts against your Claude plan | Stops once the collection holds 20 jokes (`approvedMilestone`) or at $0.25 of usage at API prices. Shares its collection, duplicate check and humor judge with the Ollama setup, so Ollama must be running. |
| `config/ollama.json` | A local model through [Ollama](https://ollama.com) | Free | Needs `ollama pull gemma4:e4b` and `ollama pull embeddinggemma`. Recognises reworded duplicates. |

```bash
npm run generate -- --config config/claude.json --count 20
npm run site:data -- --config config/ollama.json
```

To write in bulk for free, with only the basic checks, run `ollama pull llama3.2:1b-instruct-q4_K_M` and then
`npm run bulk` (add `--remote http://address:11434` for a second computer, and
`--claude` for Haiku on your Claude plan, which pauses when a plan limit is 60% full). `--openrouter qwen/qwen4-35b-a3b` adds a
paid model, up to $4 in all; save its key first with `npm run save-key -- OPENROUTER_API_KEY`. It carries on where it stopped.
Progress is in `data/local/bulk-status.txt`. These jokes have not been checked for being family-friendly.

Raise `approvedMilestone` and `spending` in the config file to go further. The worker never
publishes past `approvedMilestone`, so growth from one milestone to the next is always a decision.

Other commands (all take `--config`):

| Command | Does |
|---|---|
| `npm run generate -- --resume` | Carry on with an interrupted or paused job |
| `npm run generate -- --continuous` | Run until a limit is hit, waiting out daily budgets |
| `npm run jobs` | List jobs and why each stopped |
| `npm run recheck` | Retry candidates held while moderation was down |
| `npm run review -- --remove 42` | Remove joke 42 (then run `site:data` again) |
| `npm run deduplicate -- --hide` | Look for duplicates among published jokes |
| `npm run evaluate` | Score published jokes with the config's `humor` model, then choose the best list by comparing the top ones in pairs |
| `npm run benchmark:humor` | Check whether that model can tell jokes from flat lines |
| `npm run benchmark:verify` | Score the duplicate and quality checks against labelled examples |
| `npm run perf -- --size 100000` | Time queries and duplicate checks on a synthetic collection |

To stop every worker at once, create the file `data/local/STOP`.

## Publishing

`.github/workflows/pages.yml` checks, builds and deploys the site. For now it only runs when started by hand,
from the Actions tab. One-time setup
in the GitHub repository: Settings › Pages › Source: GitHub Actions, then Custom domain:
`jokes.tylerpeek.com`. Then add a DNS record: `jokes` CNAME `tpeek.github.io`. Add the domain on
GitHub before creating the DNS record, so nobody else can claim it in between.

## Checks

```bash
npm run check        # types, unit and integration tests, build
npm run test:e2e     # browser tests, desktop and phone, in your installed Chrome
```

## Votes and reports

Likes, dislikes and reports go to a small Cloudflare Worker with a D1 database (`apps/votes`). Each is saved with the joke's number and a
random id made by the visitor's browser. While developing they are saved on your own computer instead.

`npm run reports` lists reported jokes and can hide them. A report never hides a joke by itself.
