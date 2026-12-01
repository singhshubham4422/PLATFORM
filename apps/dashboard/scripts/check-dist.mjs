import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const INITIAL_JS_GZIP_BUDGET_BYTES = 250 * 1024;

const dist = join(process.cwd(), 'dist');
if (!existsSync(dist)) {
  console.error('dist/ does not exist; run the build first');
  process.exit(1);
}
const bad = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else {
      const text = readFileSync(path, 'latin1');
      if (/service_role|SERVICE_ROLE/i.test(text)) bad.push(path);
    }
  }
}
walk(dist);
if (bad.length) {
  console.error('Service-role material found in the client bundle:', bad.join(', '));
  process.exit(1);
}
const assetsDir = join(dist, 'assets');
if (existsSync(assetsDir)) {
  const entryJs = readdirSync(assetsDir).filter((f) => /^index-.*\.js$/.test(f));
  for (const file of entryJs) {
    const gzBytes = gzipSync(readFileSync(join(assetsDir, file))).length;
    console.log(`Initial JS bundle ${file}: ${(gzBytes / 1024).toFixed(2)} KB gzip (budget <= 250 KB)`);
    if (gzBytes > INITIAL_JS_GZIP_BUDGET_BYTES) {
      console.error(`Initial JS bundle ${file} exceeds 250 KB gzip budget (${gzBytes} bytes)`);
      process.exit(1);
    }
  }
}
console.log('dist/ contains no service-role material');
