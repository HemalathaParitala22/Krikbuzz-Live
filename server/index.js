const { createServer } = require("node:http");
const { createApp } = require("./app");

const app = createApp();
app.locals.seedAdmin();
const server = createServer(app);
const websocketServer = app.locals.attachWebSocket(server);
const interval = setInterval(() => {
  try {
    app.locals.makeDelivery();
  } catch (error) {
    console.error("Demo simulator failed:", error.message);
  }
}, 2500);
interval.unref();

const port = Number(process.env.PORT) || 3000;
server.listen(port, () => {
  console.log(`Krikbuzz Live is running at http://localhost:${port}`);
});

function shutdown() {
  clearInterval(interval);
  websocketServer.close();
  server.close(() => {
    app.locals.db.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
