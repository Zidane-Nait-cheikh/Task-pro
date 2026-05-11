// ═══════════════════════════════════════════════════════════
//  Task Pro — Express + SQLite Backend  (multi-user)
//  Uses Node.js built-in sqlite (node:sqlite) — no native build
//  Database file: taskpro.db  (auto-created on first run)
//
//  Auth Endpoints:
//    POST   /api/auth/register  — create account
//    POST   /api/auth/login     — get JWT
//    GET    /api/auth/me        — current user info
//
//  Task Endpoints (all require Bearer token):
//    GET    /api/tasks        — list my tasks
//    POST   /api/tasks        — create task
//    PUT    /api/tasks/:id    — full update
//    PATCH  /api/tasks/:id    — partial update
//    DELETE /api/tasks/:id    — delete one task
//    DELETE /api/tasks        — delete all my tasks
//    GET    /api/stats        — aggregated counts (my tasks)
//    GET    /api/health       — health check
// ═══════════════════════════════════════════════════════════

require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const path     = require('path');
const crypto   = require('crypto');
const { DatabaseSync } = require('node:sqlite');

// ── Simple pure-JS password hashing (no native deps needed) ─
// Uses Node.js built-in crypto.scrypt — same security as bcrypt
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const attempt = crypto.scryptSync(password, salt, 64).toString('hex');
  return attempt === hash;
}

// ── Simple JWT (no jsonwebtoken dep needed — pure crypto) ────
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
function signToken(payload) {
  const header  = Buffer.from(JSON.stringify({ alg:'HS256', typ:'JWT' })).toString('base64url');
  const body    = Buffer.from(JSON.stringify({ ...payload, iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000) + 60*60*24*30 })).toString('base64url');
  const sig     = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}
function verifyToken(token) {
  try {
    const [header, body, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
    if (sig !== expected) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp < Math.floor(Date.now()/1000)) return null;
    return payload;
  } catch { return null; }
}

// ── Email via Resend ─────────────────────────────────────────
const RESEND_KEY = process.env.RESEND_API_KEY;
const NOTIFY_TO  = process.env.NOTIFY_TO;
if (RESEND_KEY) console.log(`  → Email ready (Resend) → ${NOTIFY_TO || '(NOTIFY_TO not set)'}`);
else            console.log('  → Email disabled (add RESEND_API_KEY to .env)');

async function sendEmail(to, subject, html) {
  if (!RESEND_KEY) throw new Error('RESEND_API_KEY not set in .env');
  const r = await fetch('https://api.resend.com/emails', {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Task Pro <onboarding@resend.dev>', to, subject, html }),
  });
  const body = await r.json();
  if (!r.ok) throw new Error(body.message || body.name || 'Resend error');
  return body;
}

// ── Database setup ─────────────────────────────────────────
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'taskpro.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`PRAGMA journal_mode = WAL`);
db.exec(`PRAGMA foreign_keys = ON`);

// Users table
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id          TEXT PRIMARY KEY,
    username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password    TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
  CREATE INDEX IF NOT EXISTS idx_users_email    ON users(email);
`);

// Tasks table
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL DEFAULT '',
    name        TEXT NOT NULL,
    description TEXT DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'todo'
                     CHECK(status IN ('todo','inprogress','done')),
    priority    TEXT NOT NULL DEFAULT 'medium'
                     CHECK(priority IN ('high','medium','low')),
    due_date    TEXT DEFAULT NULL,
    category    TEXT DEFAULT '',
    progress    INTEGER NOT NULL DEFAULT 0,
    subtasks    TEXT    NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_status   ON tasks(status);
  CREATE INDEX IF NOT EXISTS idx_priority ON tasks(priority);
  CREATE INDEX IF NOT EXISTS idx_due      ON tasks(due_date);
  CREATE INDEX IF NOT EXISTS idx_cat      ON tasks(category);
`);

// Upgrade existing DBs (safe — catches error if column already exists)
try { db.exec(`ALTER TABLE tasks ADD COLUMN progress INTEGER NOT NULL DEFAULT 0`); } catch(_) {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN subtasks TEXT    NOT NULL DEFAULT '[]'`); } catch(_) {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN user_id  TEXT    NOT NULL DEFAULT ''`); } catch(_) {}
// Create user_id index after the column is guaranteed to exist
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_user ON tasks(user_id)`); } catch(_) {}

// ── Prepared statements ────────────────────────────────────
const stmts = {
  // Users
  createUser:  db.prepare(`INSERT INTO users (id,username,email,password) VALUES (?,?,?,?)`),
  findByName:  db.prepare(`SELECT * FROM users WHERE username = ? COLLATE NOCASE`),
  findByEmail: db.prepare(`SELECT * FROM users WHERE email = ? COLLATE NOCASE`),
  findById:    db.prepare(`SELECT * FROM users WHERE id = ?`),

  // Tasks — all scoped by user_id
  getAll:    db.prepare(`SELECT * FROM tasks WHERE user_id=? ORDER BY created_at DESC`),
  getById:   db.prepare(`SELECT * FROM tasks WHERE id=? AND user_id=?`),
  insert:    db.prepare(`
    INSERT INTO tasks (id,user_id,name,description,status,priority,due_date,category,progress,subtasks,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `),
  update:    db.prepare(`
    UPDATE tasks SET name=?,description=?,status=?,priority=?,due_date=?,category=?,progress=?,subtasks=?,updated_at=?
    WHERE id=? AND user_id=?
  `),
  delete:    db.prepare(`DELETE FROM tasks WHERE id=? AND user_id=?`),
  deleteAll: db.prepare(`DELETE FROM tasks WHERE user_id=?`),
  countAll:  db.prepare(`SELECT COUNT(*) AS n FROM tasks`),
  stats:     db.prepare(`
    SELECT
      COUNT(*)                                           AS total,
      SUM(CASE WHEN status='todo'       THEN 1 ELSE 0 END) AS todo,
      SUM(CASE WHEN status='inprogress' THEN 1 ELSE 0 END) AS inprogress,
      SUM(CASE WHEN status='done'       THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN priority='high'     THEN 1 ELSE 0 END) AS high,
      SUM(CASE WHEN priority='medium'   THEN 1 ELSE 0 END) AS medium,
      SUM(CASE WHEN priority='low'      THEN 1 ELSE 0 END) AS low,
      SUM(CASE WHEN status!='done' AND due_date IS NOT NULL
               AND due_date < date('now') THEN 1 ELSE 0 END) AS overdue
    FROM tasks WHERE user_id=?
  `),
  byCat: db.prepare(`
    SELECT category, status, COUNT(*) AS count
    FROM tasks WHERE user_id=? GROUP BY category, status ORDER BY category
  `),
};

// ── Helpers ────────────────────────────────────────────────
const uid  = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const now  = () => new Date().toISOString();

function rowToTask(r) {
  if (!r) return null;
  return {
    id:        r.id,
    name:      r.name,
    desc:      r.description ?? '',
    status:    r.status,
    priority:  r.priority,
    due:       r.due_date ?? '',
    category:  r.category ?? '',
    progress:  r.progress  ?? 0,
    subtasks:  JSON.parse(r.subtasks  || '[]'),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function validate(body, requireName = true) {
  const e = [];
  if (requireName && !body.name?.trim()) e.push('name is required');
  if (body.status   && !['todo','inprogress','done'].includes(body.status))   e.push('invalid status');
  if (body.priority && !['high','medium','low'].includes(body.priority))      e.push('invalid priority');
  return e;
}

// ── Express ────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// ── Auth middleware ─────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers['authorization'] || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'Invalid or expired token' });
  const user = stmts.findById.get(payload.userId);
  if (!user) return res.status(401).json({ error: 'User not found' });
  req.user = user;
  next();
}

// ── Auth Routes ─────────────────────────────────────────────

app.post('/api/auth/register', (req, res) => {
  try {
    const { username, email, password } = req.body;
    if (!username?.trim()) return res.status(400).json({ error: 'Username is required' });
    if (!email?.trim())    return res.status(400).json({ error: 'Email is required' });
    if (!password)         return res.status(400).json({ error: 'Password is required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    if (stmts.findByName.get(username.trim()))  return res.status(409).json({ error: 'Username already taken' });
    if (stmts.findByEmail.get(email.trim()))    return res.status(409).json({ error: 'Email already registered' });

    const id = uid();
    stmts.createUser.run(id, username.trim(), email.trim().toLowerCase(), hashPassword(password));
    const token = signToken({ userId: id });
    res.status(201).json({ token, user: { id, username: username.trim(), email: email.trim().toLowerCase() } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });
    // Allow login with email or username
    const user = stmts.findByName.get(username.trim()) || stmts.findByEmail.get(username.trim());
    if (!user || !verifyPassword(password, user.password)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = signToken({ userId: user.id });
    res.json({ token, user: { id: user.id, username: user.username, email: user.email } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  const { id, username, email } = req.user;
  res.json({ id, username, email });
});

// ── Task Routes ─────────────────────────────────────────────

app.get('/api/health', (_req, res) => {
  const { n } = stmts.countAll.get();
  res.json({ ok: true, db: DB_PATH, tasks: n });
});

// List all (mine)
app.get('/api/tasks', requireAuth, (req, res) => {
  try { res.json(stmts.getAll.all(req.user.id).map(rowToTask)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Get one (mine)
app.get('/api/tasks/:id', requireAuth, (req, res) => {
  try {
    const row = stmts.getById.get(req.params.id, req.user.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(rowToTask(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Create
app.post('/api/tasks', requireAuth, (req, res) => {
  try {
    const errs = validate(req.body, true);
    if (errs.length) return res.status(400).json({ errors: errs });

    const id = req.body.id || uid();
    const ts = now();
    const subsIn  = req.body.subtasks;
    const subsStr = typeof subsIn === 'string' ? subsIn : JSON.stringify(subsIn || []);
    stmts.insert.run(
      id, req.user.id,
      req.body.name.trim(),
      (req.body.desc || '').trim(),
      req.body.status    || 'todo',
      req.body.priority  || 'medium',
      req.body.due       || null,
      (req.body.category || '').trim(),
      req.body.progress  ?? 0,
      subsStr,
      req.body.createdAt || ts,
      ts
    );
    res.status(201).json(rowToTask(stmts.getById.get(id, req.user.id)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Full update (PUT)
app.put('/api/tasks/:id', requireAuth, (req, res) => {
  try {
    const existing = stmts.getById.get(req.params.id, req.user.id);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const errs = validate(req.body, true);
    if (errs.length) return res.status(400).json({ errors: errs });

    const subsUpd    = req.body.subtasks;
    const subsUpdStr = subsUpd !== undefined
      ? (typeof subsUpd === 'string' ? subsUpd : JSON.stringify(subsUpd))
      : (existing.subtasks || '[]');
    stmts.update.run(
      req.body.name.trim(),
      (req.body.desc || '').trim(),
      req.body.status    || existing.status,
      req.body.priority  || existing.priority,
      req.body.due       || null,
      (req.body.category || '').trim(),
      req.body.progress  ?? existing.progress ?? 0,
      subsUpdStr,
      now(),
      req.params.id, req.user.id
    );
    res.json(rowToTask(stmts.getById.get(req.params.id, req.user.id)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Partial update (PATCH)
app.patch('/api/tasks/:id', requireAuth, (req, res) => {
  try {
    const existing = stmts.getById.get(req.params.id, req.user.id);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const errs = validate(req.body, false);
    if (errs.length) return res.status(400).json({ errors: errs });

    const colMap = { name:'name', desc:'description', status:'status', priority:'priority', due:'due_date', category:'category', progress:'progress', subtasks:'subtasks' };
    const sets = ['updated_at = ?'];
    const vals = [now()];

    Object.entries(req.body).forEach(([k, v]) => {
      const col = colMap[k];
      if (col) { sets.push(`${col} = ?`); vals.push(v ?? null); }
    });
    vals.push(req.params.id, req.user.id);

    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...vals);
    res.json(rowToTask(stmts.getById.get(req.params.id, req.user.id)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete one
app.delete('/api/tasks/:id', requireAuth, (req, res) => {
  try {
    if (!stmts.getById.get(req.params.id, req.user.id)) return res.status(404).json({ error: 'Not found' });
    stmts.delete.run(req.params.id, req.user.id);
    res.json({ deleted: req.params.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete all (mine)
app.delete('/api/tasks', requireAuth, (_req, res) => {
  try { stmts.deleteAll.run(_req.user.id); res.json({ deleted: 'all' }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Aggregated stats (mine)
app.get('/api/stats', requireAuth, (req, res) => {
  try {
    const counts  = stmts.stats.get(req.user.id);
    const catRows = stmts.byCat.all(req.user.id);
    const categories = {};
    catRows.forEach(r => {
      if (!categories[r.category]) categories[r.category] = { todo:0, inprogress:0, done:0 };
      categories[r.category][r.status] = r.count;
    });
    res.json({ counts, categories });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Notifications ────────────────────────────────────────────
app.get('/api/notify/status', (_req, res) => {
  res.json({ configured: !!RESEND_KEY, to: process.env.NOTIFY_TO || null });
});

function buildEmail(tasks) {
  const rows = tasks.map(t => {
    const subs = t.subtasks?.length ? `<br><small>${t.subtasks.filter(s=>s.done).length}/${t.subtasks.length} subtasks done</small>` : '';
    return `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a3d;color:#e8e8f0">${t.name}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a3d;color:#f87171">${t.due||'—'}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a3d;color:#9ca3af">${t.status}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a3d;color:#9ca3af">${t.progress}%${subs}</td>
    </tr>`;
  }).join('');
  return `<div style="font-family:system-ui,sans-serif;background:#0f0f13;color:#e8e8f0;padding:32px;max-width:600px;margin:auto;border-radius:12px">
    <h1 style="color:#7c6fff;margin:0 0 8px">✦ Task Pro</h1>
    <p style="color:#6b7280;margin:0 0 24px">You have <strong style="color:#f87171">${tasks.length}</strong> task(s) needing attention.</p>
    <table style="width:100%;border-collapse:collapse;background:#1e1e2a;border-radius:8px;overflow:hidden">
      <thead><tr style="background:#252533">
        <th style="padding:10px 12px;text-align:left;color:#9ca3af;font-size:11px;text-transform:uppercase">Task</th>
        <th style="padding:10px 12px;text-align:left;color:#9ca3af;font-size:11px;text-transform:uppercase">Due</th>
        <th style="padding:10px 12px;text-align:left;color:#9ca3af;font-size:11px;text-transform:uppercase">Status</th>
        <th style="padding:10px 12px;text-align:left;color:#9ca3af;font-size:11px;text-transform:uppercase">Progress</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="color:#374151;font-size:12px;margin:24px 0 0">Sent by Task Pro · ${new Date().toLocaleString()}</p>
  </div>`;
}

app.post('/api/notify/task/:id', requireAuth, async (req, res) => {
  if (!RESEND_KEY) return res.status(503).json({ error: 'Add RESEND_API_KEY to .env (free at resend.com)' });
  const to = req.body?.to || NOTIFY_TO;
  if (!to) return res.status(503).json({ error: 'No recipient email — set NOTIFY_TO in .env or configure email in Settings' });
  const row = stmts.getById.get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const task = rowToTask(row);
  try {
    await sendEmail(to, `⏰ Reminder: ${task.name}`, buildEmail([task]));
    res.json({ sent: true, to });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/notify/overdue', requireAuth, async (req, res) => {
  if (!RESEND_KEY) return res.status(503).json({ error: 'Add RESEND_API_KEY to .env (free at resend.com)' });
  if (!NOTIFY_TO)  return res.status(503).json({ error: 'Add NOTIFY_TO to .env' });
  const today = new Date().toISOString().slice(0,10);
  const overdue = stmts.getAll.all(req.user.id).filter(r =>
    r.status !== 'done' && r.due_date && r.due_date <= today
  ).map(rowToTask);
  if (!overdue.length) return res.json({ sent: false, message: 'No overdue tasks' });
  try {
    await sendEmail(NOTIFY_TO, `⚠ Task Pro — ${overdue.length} overdue task${overdue.length>1?'s':''}`, buildEmail(overdue));
    res.json({ sent: true, to: NOTIFY_TO, count: overdue.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// SPA catch-all
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ── Start ──────────────────────────────────────────────────
// Export for Electron; also auto-start when run directly
module.exports = { app, PORT };

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n  ✦ Task Pro`);
    console.log(`  → http://localhost:${PORT}`);
    console.log(`  → Database: ${DB_PATH}\n`);
  });
}
