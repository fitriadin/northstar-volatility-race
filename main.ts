// Sandbox entrypoint (Node 22, standard library only, no network/secrets).
// Copies PREDICTED.json from the repository root to /output/PREDICTED.json.
// Never removes the /output directory itself (it is a grader mount point);
// only ensures it exists and overwrites the one file.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
