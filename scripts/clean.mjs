// Removes reproducible build output only (never databases, storage, .env or source).
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const t of [
  'apps/dashboard/dist',
  'apps/student-desktop/dist',
  'apps/student-desktop/target',
]) {
  rmSync(join(root, t), { recursive: true, force: true });
  console.log(`removed ${t}`);
}
