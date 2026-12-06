import { openDatabase, defaultDbPath } from "./infra/database.js";
import { InterlockStore } from "./infra/store.js";
import { InterlockService } from "./application/service.js";

/** Creates the database, applies migrations and seeds Junction A if it is empty. */
const store = new InterlockStore(openDatabase());
const service = new InterlockService(store);
await service.boot(true);
for (const j of service.list())
  console.log(`${j.config.id.padEnd(16)} ${j.config.name.padEnd(20)} mode=${j.mode} v${j.version}`);
console.log(`database: ${defaultDbPath()}`);
service.close();
store.db.close();
