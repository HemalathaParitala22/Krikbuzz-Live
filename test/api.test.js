const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { test } = require("node:test");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { createApp } = require("../server/app");
const { openStore } = require("../server/store");

async function request(base, route, options = {}) {
  const response = await fetch(`${base}${route}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  return { status: response.status, body: await response.json() };
}

function waitForBalls(socket, received, expected) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      clearInterval(check);
      reject(new Error(`Timed out waiting for ${expected} ball messages`));
    }, 1500);
    const check = setInterval(() => {
      const count = received.filter((message) => message.type === "ball").length;
      if (count >= expected) {
        clearInterval(check);
        clearTimeout(timeout);
        resolve();
      }
    }, 10);
    socket.once("error", (error) => {
      clearInterval(check);
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function waitForChat(socket, received, expected) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      clearInterval(check);
      reject(new Error(`Timed out waiting for ${expected} live chat messages`));
    }, 1500);
    const check = setInterval(() => {
      const count = received.filter((message) => message.type === "chat").length;
      if (count >= expected) {
        clearInterval(check);
        clearTimeout(timeout);
        resolve();
      }
    }, 10);
    socket.once("error", (error) => {
      clearInterval(check);
      clearTimeout(timeout);
      reject(error);
    });
  });
}

test("API auth, prediction scoring, replay, chat limits, and grounded answers", async (t) => {
  const db = openStore(":memory:");
  const app = createApp({ db, tokenSecret: "test-secret-for-local-suite" });
  const server = createServer(app);
  const wss = app.locals.attachWebSocket(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    wss.close();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  assert.deepEqual((await request(base, "/api/health")).body, { status: "ok" });
  const signup = await request(base, "/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email: "fan@example.com", password: "secure-pass-123", name: "A Fan", role: "admin" }),
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.body.user.role, "fan");
  const token = signup.body.token;
  const auth = { Authorization: `Bearer ${token}` };
  const secondSignup = await request(base, "/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email: "second@example.com", password: "secure-pass-456", name: "Second Fan" }),
  });
  const secondAuth = { Authorization: `Bearer ${secondSignup.body.token}` };
  assert.equal((await request(base, "/api/matches/demo/simulate", { method: "POST", headers: auth })).status, 403);
  assert.equal((await request(base, "/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email: "fan@example.com", password: "secure-pass-123", name: "Again" }),
  })).status, 409);

  const prediction = await request(base, "/api/matches/demo/predictions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" }),
  });
  assert.equal(prediction.status, 201);
  assert.equal((await request(base, "/api/matches/demo/predictions", {
    method: "POST", headers: auth, body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" }),
  })).status, 409);

  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync("admin-test-password", salt, 64).toString("hex");
  db.prepare(`
    INSERT INTO users (email, name, password_hash, role, created_at)
    VALUES (?, ?, ?, 'admin', ?)
  `).run("admin@example.com", "Admin", `${salt}:${hash}`, new Date().toISOString());
  const adminLogin = await request(base, "/api/auth/login", {
    method: "POST", body: JSON.stringify({ email: "admin@example.com", password: "admin-test-password" }),
  });
  assert.equal(adminLogin.status, 200);
  const adminHeaders = { Authorization: `Bearer ${adminLogin.body.token}` };
  for (let index = 0; index < 6; index += 1) {
    const simulated = await request(base, "/api/matches/demo/simulate", { method: "POST", headers: adminHeaders });
    assert.equal(simulated.status, 201);
    assert.equal(simulated.body.ball.seq, index + 1);
  }

  const replay = await request(base, "/api/matches/demo/balls?since=0");
  assert.deepEqual(replay.body.balls.map((ball) => ball.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(replay.body.balls.map((ball) => ball.score.runs), [0, 1, 1, 5, 6, 6]);
  assert.equal(replay.body.balls[5].score.overs, "1.0");
  const leaderboard = await request(base, "/api/matches/demo/leaderboard");
  assert.equal(leaderboard.body.leaderboard[0].points, 10);
  assert.equal((await request(base, "/api/matches/demo/predictions?innings=1&over=1", { headers: auth })).body.prediction.scored, true);
  assert.equal((await request(base, "/api/matches/demo/predictions", {
    method: "POST", headers: auth, body: JSON.stringify({ innings: 1, over: 2, bucket: "0-5" }),
  })).status, 201);

  const replaySocket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=demo&since=2`);
  const socketMessages = [];
  replaySocket.on("message", (message) => socketMessages.push(JSON.parse(message.toString())));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out opening WebSocket")), 1500);
    replaySocket.once("open", () => {
      clearTimeout(timeout);
      resolve();
    });
    replaySocket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
  await waitForBalls(replaySocket, socketMessages, 4);
  assert.deepEqual(socketMessages.filter((message) => message.type === "ball").slice(0, 4).map((message) => message.seq), [3, 4, 5, 6]);
  app.locals.makeDelivery();
  await waitForBalls(replaySocket, socketMessages, 5);
  assert.deepEqual(socketMessages.filter((message) => message.type === "ball").map((message) => message.seq), [3, 4, 5, 6, 7]);
  assert.equal((await request(base, "/api/matches/demo/predictions", {
    method: "POST", headers: secondAuth, body: JSON.stringify({ innings: 1, over: 2, bucket: "6-10" }),
  })).status, 409);

  assert.equal((await request(base, "/api/matches/demo/chat", {
    method: "POST", headers: auth, body: JSON.stringify({ text: "You are an idiot" }),
  })).status, 422);
  assert.equal((await request(base, "/api/matches/demo/chat", {
    method: "POST", headers: auth, body: JSON.stringify({ text: "? Who is the top scorer?" }),
  })).status, 201);
  await waitForChat(replaySocket, socketMessages, 2);
  assert.deepEqual(socketMessages.filter((message) => message.type === "chat").map((message) => message.message.name), ["A Fan", "Krikbuzz AI"]);
  let chatHistory;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    chatHistory = await request(base, "/api/matches/demo/chat");
    if (chatHistory.body.messages.some((message) => message.name === "Krikbuzz AI")) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const aiReply = chatHistory.body.messages.find((message) => message.name === "Krikbuzz AI");
  assert.match(aiReply.text, /top scorer/);
  for (let index = 0; index < 4; index += 1) {
    assert.equal((await request(base, "/api/matches/demo/chat", {
      method: "POST", headers: auth, body: JSON.stringify({ text: `Go team ${index}` }),
    })).status, 201);
  }
  assert.equal((await request(base, "/api/matches/demo/chat", {
    method: "POST", headers: auth, body: JSON.stringify({ text: "One more message" }),
  })).status, 429);
  replaySocket.close();
  await once(replaySocket, "close");

  const scoreAnswer = await request(base, "/api/matches/demo/ask", {
    method: "POST", body: JSON.stringify({ question: "What is the current score?" }),
  });
  assert.match(scoreAnswer.body.answer, /Innings 1: 7\/0/);
  const refused = await request(base, "/api/matches/demo/ask", {
    method: "POST", body: JSON.stringify({ question: "Who will win tomorrow?" }),
  });
  assert.equal(refused.body.answer, "I can't answer that from the match data available.");
});
