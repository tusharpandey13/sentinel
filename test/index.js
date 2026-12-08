// `node --test test/` resolves this directory to index.js; it loads every test file (Node strips the TS types).
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
for (const f of readdirSync(here).filter((n) => n.endsWith(".test.ts")).sort()) await import(`./${f}`);
