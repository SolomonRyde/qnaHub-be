console.log("SERVER STARTED 🚀");

const SHUTDOWN_TIMEOUT_MS = 10000;
const HOURLY_INTERVAL_MS = 60 * 60 * 1000;

async function startServer() {
  const app = require("./src/app");
  const db = require("./src/config/db");
  const expireSubscriptions = require("./src/jobs/expireSubscriptions");
  const cleanupPendingOrders = require("./src/jobs/cleanupPendingOrders");

  console.log("APP LOADED ✅");

  // DB readiness check before accepting traffic or running background jobs (F-41)
  await db.execute("SELECT 1");
  console.log("DB CONNECTED ✅");

  const port = process.env.PORT || 3000;
  const server = app.listen(port, () => console.log(`listening on ${port}`));

  // Run maintenance jobs on startup, then hourly (F-36)
  expireSubscriptions().catch(console.error);
  cleanupPendingOrders().catch(console.error);

  const expiryJob = setInterval(() => {
    expireSubscriptions().catch(console.error);
  }, HOURLY_INTERVAL_MS);
  expiryJob.unref();

  const orderCleanupJob = setInterval(() => {
    cleanupPendingOrders().catch(console.error);
  }, HOURLY_INTERVAL_MS);
  orderCleanupJob.unref();

  // Graceful shutdown on SIGINT / SIGTERM (F-41)
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal} — shutting down gracefully...`);

    clearInterval(expiryJob);
    clearInterval(orderCleanupJob);

    const forceExitTimer = setTimeout(() => {
      console.error("Forced shutdown after timeout");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();

    server.close(async (closeErr) => {
      if (closeErr) {
        console.error("Error closing HTTP server:", closeErr);
      }
      try {
        await db.end();
        console.log("DB pool closed cleanly");
      } catch (dbErr) {
        console.error("Error closing DB pool:", dbErr);
      }
      clearTimeout(forceExitTimer);
      process.exit(closeErr ? 1 : 0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

startServer().catch((err) => {
  console.error("CRASH ERROR ❌:", err);
  process.exit(1);
});
