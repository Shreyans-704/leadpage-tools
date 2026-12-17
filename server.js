import { createApp } from './src/app.js';
import { FileStore, MemoryStore } from './src/store.js';
import { PostgresStore } from './src/postgres-store.js';
import { join, resolve } from 'node:path';
const port = Number(process.env.PORT || 3000);
// Storage selection: DATABASE_URL (Supabase Postgres) wins, then local
// DATA_FILE JSON, else in-memory (resets on restart). Production stays on
// memory until DATABASE_URL is set in Vercel env — see README "Supabase setup".
const store = process.env.DATABASE_URL ? new PostgresStore(process.env.DATABASE_URL)
  : process.env.DATA_FILE ? new FileStore(resolve(process.env.DATA_FILE))
  : new MemoryStore();
const { server } = createApp({ publicDir: join(process.cwd(), 'public'), store });
export default server;
if (!process.env.VERCEL) {
  server.listen(port, () => console.log(
    `LeadPage Tools listening on http://localhost:${port} (storage: ${store.constructor.name})`));
}
