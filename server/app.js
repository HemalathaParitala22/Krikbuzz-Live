const crypto = require("node:crypto");
const express = require("express");
const path = require("node:path");
const { WebSocketServer } = require("ws");
const { generateCommentary, generateGroundedAnswer, moderateChat } = require("./ai");
const {
  bucketFor,
  ballsAfter,
  currentInnings,
  inningsStats,
  insertBall,
  matchList,
  openStore,
  publicBall,
  scoreSnapshot,
} = require("./store");

const TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
const PLAYERS = ["Rohit Sharma", "Virat Kohli", "Shubman Gill", "Suryakumar Yadav"];
const BOWLERS = ["Pat Cummins", "Mitchell Starc", "Josh Hazlewood"];
const DELIVERY_CYCLE = [
  { runs: 0, extras: 0, legal: true },
  { runs: 1, extras: 0, legal: true },
  { runs: 0, extras: 0, legal: true },
  { runs: 4, extras: 0, legal: true },
  { runs: 1, extras: 0, legal: true },
  { runs: 0, extras: 0, legal: true },
  { runs: 0, extras: 1, extraType: "wide", legal: false },
  { runs: 2, extras: 0, legal: true },
  { runs: 0, extras: 0, legal: true, wicket: true },
  { runs: 6, extras: 0, legal: true },
];

function createToken(user, secret) {
  const payload = Buffer.from(JSON.stringify({
    sub: user.id,
    role: user.role,
    exp: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS,
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function readToken(token, secret) {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest();
  let supplied;
  try {
    supplied = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!Number.isInteger(decoded.sub) || !["fan", "admin"].includes(decoded.role) || decoded.exp <= Date.now() / 1000) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function passwordHash(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function passwordMatches(password, stored) {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function createApp(options = {}) {
  const db = options.db || openStore(options.dbPath);
  const secret = options.tokenSecret || process.env.TOKEN_SECRET || crypto.randomBytes(32).toString("hex");
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));
  app.use(express.static(path.join(__dirname, "..", "public")));

  function requireAuth(req, res, next) {
    const header = req.get("authorization") || "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const claims = match ? readToken(match[1], secret) : null;
    if (!claims) return res.status(401).json({ error: "Authentication required" });
    const user = db.prepare("SELECT id, email, name, role FROM users WHERE id = ?").get(claims.sub);
    if (!user || user.role !== claims.role) return res.status(401).json({ error: "Invalid or expired token" });
    req.user = user;
    return next();
  }

  function requireAdmin(req, res, next) {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin role required" });
    return next();
  }

  function getMatch(req, res) {
    const match = db.prepare("SELECT id, home_team, away_team, status FROM matches WHERE id = ?").get(req.params.id);
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return null;
    }
    return match;
  }

  async function answerMatchQuestion(matchId, question) {
    const innings = currentInnings(db, matchId);
    const score = scoreSnapshot(db, matchId, innings);
    const normalized = question.toLowerCase();
    let groundedAnswer = "I can't answer that from the match data available.";
    const groundedFacts = {
      innings,
      score: `${score.runs}/${score.wickets}`,
      overs: score.overs,
      runRate: score.runRate.toFixed(2),
    };
    if (/top scorer|most runs|highest scorer|leading scorer/.test(normalized)) {
      const top = db.prepare(`
        SELECT batsman, SUM(runs) AS runs
        FROM balls WHERE match_id = ? AND innings = ?
        GROUP BY batsman ORDER BY runs DESC, batsman COLLATE NOCASE ASC LIMIT 1
      `).get(matchId, innings);
      groundedAnswer = top
        ? `${top.batsman} is the top scorer in innings ${innings} with ${top.runs} run${top.runs === 1 ? "" : "s"}.`
        : "There are no batting figures in the current innings yet.";
      if (top) groundedFacts.topScorer = { name: top.batsman, runs: top.runs };
    } else if (/run rate|current rate/.test(normalized)) {
      groundedAnswer = `The run rate in innings ${innings} is ${score.runRate.toFixed(2)} runs per over.`;
    } else if (/score|runs|wickets|overs|innings/.test(normalized)) {
      groundedAnswer = `Innings ${innings}: ${score.runs}/${score.wickets} after ${score.overs} overs, with a run rate of ${score.runRate.toFixed(2)}.`;
    }
    if (groundedAnswer === "I can't answer that from the match data available.") return groundedAnswer;
    return generateGroundedAnswer(question, groundedFacts, groundedAnswer);
  }

  const sockets = new Map();
  function broadcast(matchId, message) {
    const clients = sockets.get(matchId);
    if (!clients) return;
    const encoded = JSON.stringify(message);
    for (const socket of clients) {
      if (socket.readyState === 1) socket.send(encoded);
    }
  }

  function publishBall(ball) {
    broadcast("demo", { type: "ball", ...ball });
    const facts = { ...ball };
    generateCommentary(facts).then((commentary) => {
      if (commentary === ball.commentary) return;
      db.prepare("UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?")
        .run(commentary, "demo", ball.seq);
      broadcast("demo", { type: "commentary", seq: ball.seq, commentary });
    }).catch((error) => {
      console.error("Commentary update failed:", error.message);
    });
  }

  function makeDelivery() {
    const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM balls WHERE match_id = 'demo'").get();
    const pattern = DELIVERY_CYCLE[row.seq % DELIVERY_CYCLE.length];
    const match = db.prepare("SELECT id FROM matches WHERE id = 'demo'").get();
    const ball = insertBall(db, match.id, {
      ...pattern,
      batsman: PLAYERS[Math.floor(row.seq / 3) % PLAYERS.length],
      bowler: BOWLERS[Math.floor(row.seq / 6) % BOWLERS.length],
      commentary: "",
    });
    ball.commentary = `${ball.wicket ? `${ball.batsman} is out; ${ball.bowler} takes a wicket.` : `${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"} from the delivery.`}`;
    db.prepare("UPDATE balls SET commentary = ? WHERE match_id = 'demo' AND seq = ?").run(ball.commentary, ball.seq);
    publishBall(ball);
    return ball;
  }

  function seedAdmin() {
    const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || "";
    if (!email && !password) return;
    if (!email || password.length < 12) {
      throw new Error("Set both ADMIN_EMAIL and ADMIN_PASSWORD (at least 12 characters) to seed an admin.");
    }
    const name = process.env.ADMIN_NAME || "Match Admin";
    const credentials = passwordHash(password);
    db.prepare(`
      INSERT INTO users (email, name, password_hash, role, created_at)
      VALUES (?, ?, ?, 'admin', ?)
      ON CONFLICT(email) DO UPDATE SET name = excluded.name, password_hash = excluded.password_hash, role = 'admin'
    `).run(email, name, credentials, new Date().toISOString());
  }

  app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

  app.post("/api/auth/signup", (req, res) => {
    const { email, password, name } = req.body || {};
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof password !== "string" || password.length < 8 ||
        typeof name !== "string" || !name.trim() || name.trim().length > 60) {
      return res.status(400).json({ error: "Provide a valid email, a password of at least 8 characters, and a name." });
    }
    const configuredAdmin = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
    if (configuredAdmin && email.trim().toLowerCase() === configuredAdmin) {
      return res.status(403).json({ error: "This email is reserved for the configured administrator." });
    }
    try {
      const result = db.prepare(`
        INSERT INTO users (email, name, password_hash, role, created_at)
        VALUES (?, ?, ?, 'fan', ?)
      `).run(email.trim().toLowerCase(), name.trim(), passwordHash(password), new Date().toISOString());
      const user = db.prepare("SELECT id, email, name, role FROM users WHERE id = ?").get(result.lastInsertRowid);
      return res.status(201).json({ token: createToken(user, secret), user });
    } catch (error) {
      if (error.errcode === 2067) return res.status(409).json({ error: "Email is already registered." });
      throw error;
    }
  });

  app.post("/api/auth/login", (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Email and password are required." });
    }
    const user = db.prepare("SELECT id, email, name, role, password_hash FROM users WHERE email = ? COLLATE NOCASE")
      .get(email.trim());
    if (!user || !passwordMatches(password, user.password_hash)) {
      return res.status(401).json({ error: "Invalid email or password." });
    }
    const publicUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    return res.json({ token: createToken(publicUser, secret), user: publicUser });
  });

  app.get("/api/matches", (_req, res) => res.json({ matches: matchList(db) }));

  app.get("/api/matches/:id/balls", (req, res) => {
    if (!getMatch(req, res)) return;
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    if (!Number.isSafeInteger(since) || since < 0) return res.status(400).json({ error: "since must be a non-negative sequence number." });
    return res.json({ balls: ballsAfter(db, req.params.id, since).map((row) => publicBall(row, db)) });
  });

  app.get("/api/matches/:id/predictions", requireAuth, (req, res) => {
    if (!getMatch(req, res)) return;
    const innings = Number(req.query.innings);
    const over = Number(req.query.over);
    if (!Number.isInteger(innings) || !Number.isInteger(over) || innings < 1 || over < 1) {
      return res.status(400).json({ error: "Provide a valid innings and over." });
    }
    const prediction = db.prepare(`
      SELECT innings, over_number AS over, bucket, points, scored
      FROM predictions WHERE match_id = ? AND user_id = ? AND innings = ? AND over_number = ?
    `).get(req.params.id, req.user.id, innings, over);
    return res.json({ prediction: prediction ? { ...prediction, scored: Boolean(prediction.scored) } : null });
  });

  app.post("/api/matches/:id/predictions", requireAuth, (req, res) => {
    if (!getMatch(req, res)) return;
    const { innings, over, bucket } = req.body || {};
    if (!Number.isInteger(innings) || !Number.isInteger(over) || over < 1 ||
        !["0-5", "6-10", "11+"].includes(bucket)) {
      return res.status(400).json({ error: "Provide innings, a positive over number, and a valid bucket." });
    }
    const liveInnings = currentInnings(db, req.params.id);
    if (innings !== liveInnings) return res.status(409).json({ error: "Predictions are only open for the current innings." });
    const started = db.prepare(`
      SELECT MAX(over_number) AS over_number FROM balls
      WHERE match_id = ? AND innings = ?
    `).get(req.params.id, innings).over_number;
    const nextOver = started ? started + 1 : 1;
    if (over !== nextOver) return res.status(409).json({ error: "Predictions for that over are locked or not open yet." });
    try {
      const result = db.prepare(`
        INSERT INTO predictions (user_id, match_id, innings, over_number, bucket, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(req.user.id, req.params.id, innings, over, bucket, new Date().toISOString());
      return res.status(201).json({
        prediction: { id: result.lastInsertRowid, innings, over, bucket, points: 0, scored: false },
      });
    } catch (error) {
      if (error.errcode === 2067) return res.status(409).json({ error: "You already predicted this over." });
      throw error;
    }
  });

  app.get("/api/matches/:id/leaderboard", (req, res) => {
    if (!getMatch(req, res)) return;
    const leaderboard = db.prepare(`
      SELECT u.id AS userId, u.name, SUM(p.points) AS points, COUNT(*) AS predictions
      FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ?
      GROUP BY u.id, u.name
      ORDER BY points DESC, u.name COLLATE NOCASE ASC
    `).all(req.params.id);
    return res.json({ leaderboard });
  });

  app.get("/api/matches/:id/chat", (req, res) => {
    if (!getMatch(req, res)) return;
    const messages = db.prepare(`
      SELECT c.id, c.text, c.created_at AS createdAt, u.id AS userId, u.name
      FROM chat_messages c JOIN users u ON u.id = c.user_id
      WHERE c.match_id = ? ORDER BY c.id DESC LIMIT 100
    `).all(req.params.id).reverse();
    return res.json({ messages });
  });

  app.post("/api/matches/:id/chat", requireAuth, async (req, res) => {
    if (!getMatch(req, res)) return;
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > 500) return res.status(400).json({ error: "Message must contain 1-500 characters." });
    const since = new Date(Date.now() - 10_000).toISOString();
    const recent = db.prepare(`
      SELECT COUNT(*) AS count FROM chat_messages
      WHERE user_id = ? AND match_id = ? AND created_at > ?
    `).get(req.user.id, req.params.id, since).count;
    if (recent >= 5) return res.status(429).json({ error: "Chat is limited to 5 messages every 10 seconds." });
    let allowed;
    try {
      allowed = await moderateChat(text);
    } catch (error) {
      console.error("Chat moderation failed:", error.message);
      return res.status(503).json({ error: "Chat moderation is temporarily unavailable." });
    }
    if (!allowed) return res.status(422).json({ error: "That message was blocked by chat moderation." });
    const createdAt = new Date().toISOString();
    const result = db.prepare(`
      INSERT INTO chat_messages (user_id, match_id, text, created_at) VALUES (?, ?, ?, ?)
    `).run(req.user.id, req.params.id, text, createdAt);
    const message = { id: result.lastInsertRowid, text, createdAt, userId: req.user.id, name: req.user.name };
    broadcast(req.params.id, { type: "chat", message });
    if (text.startsWith("?") && text.slice(1).trim()) {
      answerMatchQuestion(req.params.id, text.slice(1).trim()).then((answer) => {
        const replyAt = new Date().toISOString();
        const aiUser = db.prepare("SELECT id FROM users WHERE email = 'match-ai@system.invalid'").get();
        const replyId = db.prepare(`
          INSERT INTO chat_messages (user_id, match_id, text, created_at) VALUES (?, ?, ?, ?)
        `).run(aiUser.id, req.params.id, answer, replyAt).lastInsertRowId;
        const reply = { id: replyId, text: answer, createdAt: replyAt, userId: aiUser.id, name: "Krikbuzz AI" };
        broadcast(req.params.id, { type: "chat", message: reply });
      }).catch((error) => {
        console.error("Live chat answer failed:", error.message);
      });
    }
    return res.status(201).json({ message });
  });

  app.post("/api/matches/:id/ask", async (req, res) => {
    if (!getMatch(req, res)) return;
    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!question || question.length > 300) return res.status(400).json({ error: "Question must contain 1-300 characters." });
    const answer = await answerMatchQuestion(req.params.id, question);
    return res.json({ answer });
  });

  app.post("/api/matches/:id/simulate", requireAuth, requireAdmin, (req, res) => {
    if (!getMatch(req, res)) return;
    return res.status(201).json({ ball: makeDelivery() });
  });

  app.use((error, _req, res, _next) => {
    if (error instanceof SyntaxError && "body" in error) return res.status(400).json({ error: "Invalid JSON body." });
    console.error("API request failed:", error.message);
    return res.status(500).json({ error: "Internal server error." });
  });

  app.locals.db = db;
  app.locals.seedAdmin = seedAdmin;
  app.locals.makeDelivery = makeDelivery;
  app.locals.attachWebSocket = (server) => {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
    server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (client) => wss.emit("connection", client, request));
    });
    wss.on("connection", (socket, request) => {
      const url = new URL(request.url, "http://localhost");
      const matchId = url.searchParams.get("matchId") || "demo";
      const since = Number(url.searchParams.get("since") || 0);
      const match = db.prepare("SELECT id FROM matches WHERE id = ?").get(matchId);
      if (!match || !Number.isSafeInteger(since) || since < 0) {
        socket.close(1008, "Invalid match or sequence");
        return;
      }
      const missed = ballsAfter(db, matchId, since);
      for (const row of missed) {
        if (socket.readyState !== 1) break;
        socket.send(JSON.stringify({ type: "ball", ...publicBall(row, db) }));
      }
      if (socket.readyState !== 1) return;
      if (!sockets.has(matchId)) sockets.set(matchId, new Set());
      sockets.get(matchId).add(socket);
      socket.on("close", () => {
        const clients = sockets.get(matchId);
        if (!clients) return;
        clients.delete(socket);
        if (clients.size === 0) sockets.delete(matchId);
      });
    });
    return wss;
  };
  return app;
}

function simulatedDelivery(app) {
  return app.locals.makeDelivery();
}

module.exports = { createApp, simulatedDelivery };
