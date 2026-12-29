// Saves an API key to .env.local without showing it or leaving it in the shell history.
// Usage: npm run save-key -- TYPESAFE_API_KEY
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

const name = process.argv[2] ?? "";
if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
  console.error("Say which key to save, for example: npm run save-key -- TYPESAFE_API_KEY");
  process.exit(1);
}
const file = ".env.local";
// What is typed goes to an output that discards it, so the key never appears on screen.
const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
const input = createInterface({ input: process.stdin, output: silent, terminal: process.stdin.isTTY });
// Only now, with the terminal no longer echoing, is it safe to ask.
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write("Paste the key and press Return (it stays hidden): ");
input.once("SIGINT", () => process.exit(1));
input.once("line", (line) => {
  input.close();
  const key = line.replace(/\s/g, "");
  console.log();
  if (!/^[\x21-\x7e]+$/.test(key)) {
    console.error("That does not look like a key, so nothing was saved.");
    process.exit(1);
  }
  const others = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l && !l.startsWith(`${name}=`)) : [];
  writeFileSync(file, [...others, `${name}=${key}`, ""].join("\n"), { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`Saved ${name} (${key.length} characters) to ${file}, which git ignores.`);
});
