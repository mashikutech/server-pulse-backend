import { prune } from "./metrics";
import { startWorker } from "./sms";
import "dotenv/config";
import { app, db } from "./app";
const cleanup = setInterval(
  () => void prune(db).catch(() => console.error("Metric cleanup failed")),
  60000,
);
const stopWorker = startWorker(db);
const server = app.listen(Number(process.env.PORT || 3000), "127.0.0.1", () =>
  console.log("ServerPulse listening", server.address()),
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    clearInterval(cleanup);
    stopWorker();
    server.close(() => void db.$disconnect());
  });
