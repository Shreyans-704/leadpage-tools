import { createApp } from './src/app.js';
import { FileStore } from './src/store.js';
import { join, resolve } from 'node:path';
const port = Number(process.env.PORT || 3000);
// Default storage is in-memory and resets on restart. Set DATA_FILE to a
// local JSON path (single long-lived process only) to persist across local
// restarts. Production/serverless needs Postgres — see STATUS.md.
const store = process.env.DATA_FILE ? new FileStore(resolve(process.env.DATA_FILE)) : undefined;
const { server } = createApp({ publicDir: join(process.cwd(), 'public'), store });
// Vercel (@vercel/node) invokes the exported server as a function; only
// listen on a port for local/long-lived runs.
export default server;
if (!process.env.VERCEL) {
  server.listen(port, () => console.log(
    `LeadPage Tools listening on http://localhost:${port} (storage: ${store ? 'FileStore ' + process.env.DATA_FILE : 'MemoryStore, resets on restart'})`));
}
