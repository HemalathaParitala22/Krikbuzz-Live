const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const DEMO_MATCH = {
  id: "demo",
  homeTeam: "India",
  awayTeam: "Australia",
};

function openStore(filename = path.join(process.cwd(), "data", "krikbuzz.sqlite")) {
  if (filename !== ":memory:") {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }

  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('fan', 'admin')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS balls (
      match_id TEXT NOT NULL REFERENCES matches(id),
      seq INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      ball_number INTEGER NOT NULL,
      batsman TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs INTEGER NOT NULL,
      extras INTEGER NOT NULL,
      extra_type TEXT,
      wicket INTEGER NOT NULL,
      legal INTEGER NOT NULL,
      commentary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (match_id, seq)
    );
    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      match_id TEXT NOT NULL REFERENCES matches(id),
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INTEGER NOT NULL DEFAULT 0,
      scored INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (user_id, match_id, innings, over_number)
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      match_id TEXT NOT NULL REFERENCES matches(id),
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS balls_match_innings_over ON balls(match_id, innings, over_number);
    CREATE INDEX IF NOT EXISTS chat_match_created ON chat_messages(match_id, created_at);
    CREATE INDEX IF NOT EXISTS predictions_match ON predictions(match_id, points);
  `);
  db.prepare(`
    INSERT OR IGNORE INTO matches (id, home_team, away_team, status, created_at)
    VALUES (?, ?, ?, 'live', ?)
  `).run(DEMO_MATCH.id, DEMO_MATCH.homeTeam, DEMO_MATCH.awayTeam, new Date().toISOString());
  db.prepare(`
    INSERT OR IGNORE INTO users (email, name, password_hash, role, created_at)
    VALUES ('match-ai@system.invalid', 'Krikbuzz AI', 'disabled', 'fan', ?)
  `).run(new Date().toISOString());

  return db;
}

function currentInnings(db, matchId) {
  const row = db.prepare("SELECT MAX(innings) AS innings FROM balls WHERE match_id = ?").get(matchId);
  const innings = row.innings || 1;
  if (!row.innings) return innings;
  const stats = inningsStats(db, matchId, innings);
  return stats.legal_balls >= 120 || stats.wickets >= 10 ? innings + 1 : innings;
}

function inningsStats(db, matchId, innings, throughSeq) {
  if (throughSeq !== undefined) {
    return db.prepare(`
      SELECT
        COALESCE(SUM(runs + extras), 0) AS runs,
        COALESCE(SUM(wicket), 0) AS wickets,
        COALESCE(SUM(legal), 0) AS legal_balls,
        COUNT(*) AS deliveries
      FROM balls WHERE match_id = ? AND innings = ? AND seq <= ?
    `).get(matchId, innings, throughSeq);
  }
  return db.prepare(`
    SELECT
      COALESCE(SUM(runs + extras), 0) AS runs,
      COALESCE(SUM(wicket), 0) AS wickets,
      COALESCE(SUM(legal), 0) AS legal_balls,
      COUNT(*) AS deliveries
    FROM balls WHERE match_id = ? AND innings = ?
  `).get(matchId, innings);
}

function scoreSnapshot(db, matchId, innings = currentInnings(db, matchId), throughSeq) {
  const stats = inningsStats(db, matchId, innings, throughSeq);
  const overs = `${Math.floor(stats.legal_balls / 6)}.${stats.legal_balls % 6}`;
  const runRate = stats.legal_balls
    ? Number((stats.runs / (stats.legal_balls / 6)).toFixed(2))
    : 0;
  return { innings, runs: stats.runs, wickets: stats.wickets, legalBalls: stats.legal_balls, overs, runRate };
}

function publicBall(row, db) {
  const score = row.score_runs === undefined
    ? scoreSnapshot(db, row.match_id, row.innings, row.seq)
    : (() => {
      const overs = `${Math.floor(row.score_legal_balls / 6)}.${row.score_legal_balls % 6}`;
      const runRate = row.score_legal_balls
        ? Number((row.score_runs / (row.score_legal_balls / 6)).toFixed(2))
        : 0;
      return {
        innings: row.innings,
        runs: row.score_runs,
        wickets: row.score_wickets,
        legalBalls: row.score_legal_balls,
        overs,
        runRate,
      };
    })();
  return {
    seq: row.seq,
    innings: row.innings,
    over: row.over_number,
    ball: row.ball_number,
    batsman: row.batsman,
    bowler: row.bowler,
    runs: row.runs,
    extras: row.extras,
    extraType: row.extra_type,
    totalRuns: row.runs + row.extras,
    wicket: Boolean(row.wicket),
    legal: Boolean(row.legal),
    commentary: row.commentary,
    createdAt: row.created_at,
    score,
  };
}

function ballsAfter(db, matchId, since) {
  return db.prepare(`
    WITH snapshots AS (
      SELECT b.*,
        SUM(runs + extras) OVER (PARTITION BY innings ORDER BY seq ROWS UNBOUNDED PRECEDING) AS score_runs,
        SUM(wicket) OVER (PARTITION BY innings ORDER BY seq ROWS UNBOUNDED PRECEDING) AS score_wickets,
        SUM(legal) OVER (PARTITION BY innings ORDER BY seq ROWS UNBOUNDED PRECEDING) AS score_legal_balls
      FROM balls b WHERE match_id = ?
    )
    SELECT * FROM snapshots WHERE seq > ? ORDER BY seq
  `).all(matchId, since);
}

function nextSequence(db, matchId) {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM balls WHERE match_id = ?").get(matchId);
  return row.seq + 1;
}

function insertBall(db, matchId, delivery) {
  const innings = currentInnings(db, matchId);
  let stats = inningsStats(db, matchId, innings);
  if (stats.legal_balls >= 120 || stats.wickets >= 10) {
    const nextInnings = innings + 1;
    db.prepare("UPDATE matches SET status = 'live' WHERE id = ?").run(matchId);
    delivery.innings = nextInnings;
    stats = { legal_balls: 0 };
  } else {
    delivery.innings = innings;
  }

  const seq = nextSequence(db, matchId);
  const legalBefore = stats.legal_balls;
  const row = {
    match_id: matchId,
    seq,
    innings: delivery.innings,
    over_number: Math.floor(legalBefore / 6) + 1,
    ball_number: (legalBefore % 6) + 1,
    batsman: delivery.batsman,
    bowler: delivery.bowler,
    runs: delivery.runs,
    extras: delivery.extras,
    extra_type: delivery.extraType || null,
    wicket: delivery.wicket ? 1 : 0,
    legal: delivery.legal ? 1 : 0,
    commentary: delivery.commentary,
    created_at: new Date().toISOString(),
  };

  db.prepare(`
    INSERT INTO balls (
      match_id, seq, innings, over_number, ball_number, batsman, bowler,
      runs, extras, extra_type, wicket, legal, commentary, created_at
    ) VALUES (
      $match_id, $seq, $innings, $over_number, $ball_number, $batsman, $bowler,
      $runs, $extras, $extra_type, $wicket, $legal, $commentary, $created_at
    )
  `).run(row);

  const completedInnings = row.wicket && inningsStats(db, matchId, row.innings).wickets >= 10;
  const reachedLimit = row.legal && row.ball_number === 6;
  if (reachedLimit || completedInnings) {
    scoreCompletedOver(db, matchId, row.innings, row.over_number);
  }
  return publicBall(row, db);
}

function bucketFor(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

function scoreCompletedOver(db, matchId, innings, overNumber) {
  const overRuns = db.prepare(`
    SELECT COALESCE(SUM(runs + extras), 0) AS runs
    FROM balls WHERE match_id = ? AND innings = ? AND over_number = ?
  `).get(matchId, innings, overNumber).runs;
  const actual = bucketFor(overRuns);
  const buckets = ["0-5", "6-10", "11+"];
  const actualIndex = buckets.indexOf(actual);
  const predictions = db.prepare(`
    SELECT id, bucket FROM predictions
    WHERE match_id = ? AND innings = ? AND over_number = ? AND scored = 0
  `).all(matchId, innings, overNumber);
  const update = db.prepare("UPDATE predictions SET points = ?, scored = 1 WHERE id = ?");
  for (const prediction of predictions) {
    const index = buckets.indexOf(prediction.bucket);
    update.run(index === actualIndex ? 10 : Math.abs(index - actualIndex) === 1 ? 3 : 0, prediction.id);
  }
}

function matchList(db) {
  return db.prepare("SELECT id, home_team, away_team, status FROM matches ORDER BY id").all().map((match) => ({
    id: match.id,
    homeTeam: match.home_team,
    awayTeam: match.away_team,
    status: match.status,
    score: scoreSnapshot(db, match.id),
  }));
}

module.exports = {
  DEMO_MATCH,
  bucketFor,
  ballsAfter,
  currentInnings,
  inningsStats,
  insertBall,
  matchList,
  openStore,
  publicBall,
  scoreSnapshot,
};
