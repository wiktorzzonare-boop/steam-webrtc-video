import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const source = join(root, "webview", "index.html");
const docsDir = join(root, "docs");
const target = join(docsDir, "index.html");

if (!existsSync(source)) {
  console.error(`[sync-docs] Missing web guest source: ${source}`);
  process.exit(1);
}

mkdirSync(docsDir, { recursive: true });
copyFileSync(source, target);

const nojekyll = join(docsDir, ".nojekyll");
if (!existsSync(nojekyll)) writeFileSync(nojekyll, "");

console.log(`[sync-docs] Copied webview/index.html -> docs/index.html`);
