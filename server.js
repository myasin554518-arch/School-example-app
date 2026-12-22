const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const ANSWER_PEEK_FEE = 5;
const QUESTION_TIME_MS = 10000;
const PEEK_DURATION_MS = 10000;
const CLOCK_GRACE_MS = 350;
const ADMIN_KEY = process.env.ADMIN_KEY || "change-this-strong-key";

const dbPath = process.env.DB_PATH || path.join(__dirname, "exam.db");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    balance INTEGER NOT NULL DEFAULT 50,
    spent INTEGER NOT NULL DEFAULT 0,
    violations INTEGER NOT NULL DEFAULT 0,
    active_question_id INTEGER,
    active_started_at INTEGER,
    active_expires_at INTEGER,
    peek_question_id INTEGER,
    peek_expires_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS attempts (
    player_id TEXT NOT NULL,
    question_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    picked_index INTEGER NOT NULL,
    peek_used INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (player_id, question_id),
    FOREIGN KEY (player_id) REFERENCES players(id)
  );

  CREATE TABLE IF NOT EXISTS custom_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    grade INTEGER NOT NULL,
    subject TEXT NOT NULL,
    q TEXT NOT NULL,
    options_json TEXT NOT NULL,
    correct_index INTEGER NOT NULL
  );
`);

const questions = JSON.parse(
  fs.readFileSync(path.join(__dirname, "questions.json"), "utf8")
);
const questionById = new Map(questions.map((q) => [q.id, q]));

function loadCustomQuestionsIntoMemory() {
  const rows = db.prepare("SELECT * FROM custom_questions").all();
  rows.forEach((r) => {
    const item = {
      id: 100000 + r.id,
      grade: r.grade,
      subject: r.subject,
      q: r.q,
      options: JSON.parse(r.options_json),
      correctIndex: r.correct_index
    };
    if (!questionById.has(item.id)) {
      questions.push(item);
      questionById.set(item.id, item);
    }
  });
}
loadCustomQuestionsIntoMemory();

const getPlayerStmt = db.prepare("SELECT * FROM players WHERE id = ?");
const insertPlayerStmt = db.prepare(
  "INSERT INTO players (id, balance, spent, violations) VALUES (?, 50, 0, 0)"
);
const getAttemptStmt = db.prepare(
  "SELECT * FROM attempts WHERE player_id = ? AND question_id = ?"
);
const insertAttemptStmt = db.prepare(`
  INSERT OR IGNORE INTO attempts
    (player_id, question_id, status, picked_index, peek_used, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);

function getOrCreatePlayer(playerId) {
  const cleanId = String(playerId || "").trim();
  if (!cleanId) return null;
  let row = getPlayerStmt.get(cleanId);
  if (!row) {
    insertPlayerStmt.run(cleanId);
    row = getPlayerStmt.get(cleanId);
  }
  return row;
}

function requireAdmin(req, res, next) {
  const key = req.headers["x-admin-key"];
  if (!key || key !== ADMIN_KEY) {
    return res.status(401).json({ error: "د اډمین کیلي ناسمه ده." });
  }
  next();
}

const finalizeViolationTx = db.transaction((playerId) => {
  const p = getPlayerStmt.get(playerId);
  if (!p) return 0;

  let added = 0;
  if (p.active_question_id !== null) {
    insertAttemptStmt.run(p.id, p.active_question_id, "cheat", -1, 0, Date.now());
    added += 1;
  }
  if (p.peek_question_id !== null) {
    db.prepare(
      "UPDATE attempts SET peek_used = 1 WHERE player_id = ? AND question_id = ?"
    ).run(p.id, p.peek_question_id);
    added += 1;
  }
  if (added > 0) {
    db.prepare(`
      UPDATE players
      SET violations = violations + ?,
          active_question_id = NULL,
          active_started_at = NULL,
          active_expires_at = NULL,
          peek_question_id = NULL,
          peek_expires_at = NULL
      WHERE id = ?
    `).run(added, p.id);
  }
  return getPlayerStmt.get(playerId).violations;
});

app.post("/api/question/next", (req, res) => {
  const { playerId, grade = 0, subject = "ټول مضامین" } = req.body || {};
  const player = getOrCreatePlayer(playerId);
  if (!player) {
    return res.status(400).json({ error: "د ګډونوال نوم اړین دی." });
  }

  finalizeViolationTx(player.id);

  const triedIds = new Set(
    db
      .prepare("SELECT question_id FROM attempts WHERE player_id = ?")
      .all(player.id)
      .map((r) => r.question_id)
  );

  const pool = questions.filter((q) => {
    const okGrade = Number(grade) === 0 || q.grade === Number(grade);
    const okSubj = subject === "ټول مضامین" || q.subject === subject;
    return okGrade && okSubj && !triedIds.has(q.id);
  });

  if (pool.length === 0) {
    return res.json({
      done: true,
      message: "په دې برخه کې نور پټ سوالونه پاتې نه دي."
    });
  }

  const chosen = pool[crypto.randomInt(0, pool.length)];
  const startedAt = Date.now();
  const expiresAt = startedAt + QUESTION_TIME_MS;

  db.prepare(`
    UPDATE players
    SET active_question_id = ?, active_started_at = ?, active_expires_at = ?
    WHERE id = ?
  `).run(chosen.id, startedAt, expiresAt, player.id);

  res.json({
    token: crypto
      .createHash("sha256")
      .update(`${player.id}:${chosen.id}:${startedAt}`)
      .digest("hex")
      .slice(0, 16),
    grade: chosen.grade,
    subject: chosen.subject,
    q: chosen.q,
    options: chosen.options,
    expiresAt
  });
});

app.post("/api/question/answer", (req, res) => {
  const { playerId, pickedIndex } = req.body || {};
  const player = getOrCreatePlayer(playerId);
  if (!player || player.active_question_id === null) {
    return res.status(400).json({ error: "فعاله پوښتنه نشته." });
  }

  const qid = player.active_question_id;
  const expiresAt = player.active_expires_at;
  const item = questionById.get(qid);

  db.prepare(`
    UPDATE players
    SET active_question_id = NULL, active_started_at = NULL, active_expires_at = NULL
    WHERE id = ?
  `).run(player.id);

  if (!item || getAttemptStmt.get(player.id, qid)) {
    return res.status(409).json({ error: "دا سوال مخکې بلاک شوی دی." });
  }

  const onTime = Date.now() <= expiresAt + CLOCK_GRACE_MS;
  const validPick =
    Number.isInteger(pickedIndex) && pickedIndex >= 0 && pickedIndex <= 3;
  const isCorrect = onTime && validPick && pickedIndex === item.correctIndex;
  const status = isCorrect ? "correct" : onTime ? "wrong" : "timeout";

  insertAttemptStmt.run(
    player.id,
    qid,
    status,
    validPick ? pickedIndex : -1,
    0,
    Date.now()
  );

  const updated = getPlayerStmt.get(player.id);
  res.json({
    questionId: qid,
    status,
    peekFee: ANSWER_PEEK_FEE,
    balance: updated.balance
  });
});

const peekTx = db.transaction((playerId, lastQuestionId) => {
  const p = getOrCreatePlayer(playerId);
  if (!p) return { code: 400, body: { error: "ګډونوال ونه موندل شو." } };

  const qid = Number(lastQuestionId);
  const att = getAttemptStmt.get(p.id, qid);
  const item = questionById.get(qid);
  if (!att || !item) {
    return { code: 404, body: { error: "لومړی سوال ته ځواب ورکړئ." } };
  }
  if (att.peek_used === 1) {
    return {
      code: 403,
      body: { error: "سم ځواب مخکې یو ځل ښودل شوی او اوس قفل دی." }
    };
  }
  if (p.balance < ANSWER_PEEK_FEE) {
    return {
      code: 402,
      body: { error: "موجودي کافي نه ده (۵ افغانۍ اړینې دي)." }
    };
  }

  const expiresAt = Date.now() + PEEK_DURATION_MS;
  db.prepare(`
    UPDATE players
    SET balance = balance - ?,
        spent = spent + ?,
        peek_question_id = ?,
        peek_expires_at = ?
    WHERE id = ?
  `).run(ANSWER_PEEK_FEE, ANSWER_PEEK_FEE, qid, expiresAt, p.id);

  db.prepare(
    "UPDATE attempts SET peek_used = 1 WHERE player_id = ? AND question_id = ?"
  ).run(p.id, qid);

  return {
    code: 200,
    body: {
      correctOption: item.options[item.correctIndex],
      expiresAt,
      balance: p.balance - ANSWER_PEEK_FEE
    }
  };
});

app.post("/api/question/peek", (req, res) => {
  const { playerId, lastQuestionId } = req.body || {};
  const result = peekTx(playerId, lastQuestionId);
  res.status(result.code).json(result.body);
});

app.post("/api/violation", (req, res) => {
  const player = getOrCreatePlayer((req.body || {}).playerId);
  if (!player) {
    return res.status(400).json({ error: "ګډونوال ونه موندل شو." });
  }
  const violations = finalizeViolationTx(player.id);
  res.json({ ok: true, violations });
});

app.get("/api/leaderboard", (_req, res) => {
  const rows = db
    .prepare(`
      SELECT
        p.id AS name,
        COUNT(a.question_id) AS total,
        COALESCE(SUM(CASE WHEN a.status = 'correct' THEN 1 ELSE 0 END), 0) AS correct,
        COALESCE(SUM(CASE WHEN a.status != 'correct' THEN 1 ELSE 0 END), 0) AS failed,
        p.violations,
        p.spent
      FROM players p
      LEFT JOIN attempts a ON a.player_id = p.id
      GROUP BY p.id
    `)
    .all()
    .map((r) => ({ ...r, score: r.correct * 10 }));

  rows.sort(
    (a, b) =>
      b.score - a.score ||
      a.violations - b.violations ||
      a.failed - b.failed ||
      a.spent - b.spent
  );

  const board = rows.map((r, i) => ({
    rank: i + 1,
    ...r,
    prize:
      r.score <= 0
        ? "—"
        : r.violations > 0
          ? "د سرغړونې له امله تر بیاکتنې لاندې"
          : i === 0
            ? "لومړۍ جایزه (طلايي مډال)"
            : i === 1
              ? "دویمه جایزه (سپین‌زر مډال)"
              : i === 2
                ? "درېیمه جایزه (برونزي مډال)"
                : "ستاینلیک"
  }));

  res.json(board);
});

app.post("/api/admin/question", requireAdmin, (req, res) => {
  const { grade, subject, q, options, correctIndex } = req.body || {};
  const g = Number(grade);
  const ci = Number(correctIndex);
  if (
    !Number.isInteger(g) ||
    g < 1 ||
    g > 12 ||
    !subject ||
    !q ||
    !Array.isArray(options) ||
    options.length !== 4 ||
    options.some((o) => !String(o).trim()) ||
    !Number.isInteger(ci) ||
