import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const path = p => fileURLToPath(new URL(p, import.meta.url));
await build({absWorkingDir:path('.'),preserveSymlinks:true,entryPoints:[path('./scene.js')],outfile:path('../../public/cortex-hero/scene.js'),minify:true,bundle:true,format:'esm',platform:'browser',target:'es2022',legalComments:'inline'});
