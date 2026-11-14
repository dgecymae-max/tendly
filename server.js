require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const rateLimit = require('express-rate-limit');

const isProd = process.env.NODE_ENV === 'production';
if (isProd && !process.env.SESSION_SECRET) {
  console.error('SESSION_SECRET must be set when NODE_ENV=production');
  process.exit(1);
}

const app = express();
if (isProd) app.set('trust proxy', 1); // needed behind Nginx / Render / Railway etc. for secure cookies
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.redirect('/tendly.html'));

// ---------- DB connection pool ----------
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER || 'tendly',
  password: process.env.DB_PASSWORD || 'tendlypass',
  database: process.env.DB_NAME || 'tendly_db',
  waitForConnections: true,
  connectionLimit: 10,
  dateStrings: true, // return DATE/DATETIME as plain strings, not JS Date objects (avoids timezone drift)
});

// ---------- Sessions (stored in MySQL; the `sessions` table is created automatically) ----------
app.use(
  session({
    name: 'tendly.sid',
    secret: process.env.SESSION_SECRET || 'dev-only-secret-change-me',
    resave: false,
    saveUninitialized: false,
    store: new MySQLStore({}, pool),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : isProd,
      maxAge: 1000 * 60 * 60 * 24 * 14, // 14 days
    },
  })
);

// ---------- Helpers: map between DB rows and the shape the frontend expects ----------
// DB: due_date 'YYYY-MM-DD', remind_at 'YYYY-MM-DD HH:MM:SS'
// API/frontend: due 'YYYY-MM-DD', remind 'YYYY-MM-DDTHH:MM' (matches <input type="datetime-local">)
function dbDateTimeToApi(v) {
  if (!v) return '';
  return v.replace(' ', 'T').slice(0, 16);
}
function apiDateTimeToDb(v) {
  if (!v) return null;
  return v.replace('T', ' ') + (v.length === 16 ? ':00' : '');
}

const PRIORITIES = ['Low', 'Medium', 'High'];
const THEMES = ['light', 'dark'];

// Only returns the task if it belongs to this user
async function fetchTaskWithSubtasks(taskId, userId) {
  const [[task]] = await pool.query('SELECT * FROM tasks WHERE id = ? AND user_id = ?', [taskId, userId]);
  if (!task) return null;
  const [subtasks] = await pool.query(
    'SELECT id, title, done FROM subtasks WHERE task_id = ? ORDER BY sort_order ASC, id ASC',
    [taskId]
  );
  const [gt] = await pool.query('SELECT group_id FROM group_tasks WHERE task_id = ?', [taskId]);
  return {
    id: task.id,
    title: task.title,
    due: task.due_date || '',
    remind: dbDateTimeToApi(task.remind_at),
    status: task.status,
    details: task.details || '',
    priority: task.priority || 'Medium',
    completed: dbDateTimeToApi(task.completed_at),
    groups: gt.map(g => g.group_id),
    subtasks: subtasks.map(s => ({ id: 'db' + s.id, title: s.title, done: !!s.done })),
  };
}

// Earliest due date the server accepts. It allows one day of slack so that users in
// timezones ahead of / behind the server can still pick "today" on their own calendar.
function earliestAllowedDue() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// ---------- Accounts ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const cleanEmail = v => String(v || '').trim().toLowerCase();
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12); // keeps login timing similar for unknown emails

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please try again in a few minutes.' },
});

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not signed in' });
  next();
}

// New session id on login (prevents session fixation)
function startSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => {
      if (err) return reject(err);
      req.session.userId = user.id;
      req.session.save(err2 => (err2 ? reject(err2) : resolve()));
    });
  });
}

// POST /api/auth/register
app.post('/api/auth/register', authLimiter, async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = cleanEmail(req.body.email);
  const password = String(req.body.password || '');

  if (!name || name.length > 100) return res.status(400).json({ error: 'Please enter your name.' });
  if (!EMAIL_RE.test(email) || email.length > 255)
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (password.length < 8 || Buffer.byteLength(password) > 72)
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const conn = await pool.getConnection();
  try {
    const hash = await bcrypt.hash(password, 12);
    await conn.beginTransaction();
    const [r] = await conn.query('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)', [name, email, hash]);
    const [[{ c }]] = await conn.query('SELECT COUNT(*) AS c FROM users');
    // the very first account inherits any tasks created before accounts existed
    if (Number(c) === 1) await conn.query('UPDATE tasks SET user_id = ? WHERE user_id IS NULL', [r.insertId]);
    await conn.commit();

    const user = { id: r.insertId, name, email, theme: null };
    await startSession(req, user);
    res.status(201).json({ user });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'An account with that email already exists.' });
    console.error(err);
    res.status(500).json({ error: 'Failed to create account' });
  } finally {
    conn.release();
  }
});

// POST /api/auth/login
app.post('/api/auth/login', authLimiter, async (req, res) => {
  const email = cleanEmail(req.body.email);
  const password = String(req.body.password || '');
  if (!email || !password) return res.status(400).json({ error: 'Enter your email and password.' });

  try {
    const [rows] = await pool.query('SELECT id, name, email, theme, password_hash FROM users WHERE email = ?', [email]);
    const row = rows[0];
    const ok = await bcrypt.compare(password, row ? row.password_hash : DUMMY_HASH);
    if (!row || !ok) return res.status(401).json({ error: 'Incorrect email or password.' });

    const user = { id: row.id, name: row.name, email: row.email, theme: row.theme };
    await startSession(req, user);
    res.json({ user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to sign in' });
  }
});

// POST /api/auth/logout
app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: 'Failed to log out' });
    }
    res.clearCookie('tendly.sid');
    res.json({ ok: true });
  });
});

// GET /api/auth/me — who is signed in (401 if nobody)
app.get('/api/auth/me', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    const [rows] = await pool.query('SELECT id, name, email, theme FROM users WHERE id = ?', [req.session.userId]);
    if (!rows[0]) return req.session.destroy(() => res.status(401).json({ error: 'Not signed in' }));
    res.json({ user: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load account' });
  }
});

// PUT /api/auth/theme — remember the user's light/dark choice on their account
app.put('/api/auth/theme', requireAuth, async (req, res) => {
  const theme = req.body.theme;
  if (!THEMES.includes(theme)) return res.status(400).json({ error: 'Invalid theme.' });
  try {
    await pool.query('UPDATE users SET theme = ? WHERE id = ?', [theme, req.session.userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save theme' });
  }
});

// Everything under /api/tasks needs a signed-in user
app.use('/api/tasks', requireAuth);

// ---------- Routes ----------

// GET /api/tasks — list the signed-in user's tasks with their subtasks
app.get('/api/tasks', async (req, res) => {
  try {
    const userId = req.session.userId;
    const [tasks] = await pool.query('SELECT id FROM tasks WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC', [userId]);
    const full = await Promise.all(tasks.map(t => fetchTaskWithSubtasks(t.id, userId)));
    res.json(full);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load tasks' });
  }
});

// POST /api/tasks — create a task (with optional subtasks)
app.post('/api/tasks', async (req, res) => {
  const userId = req.session.userId;
  const { title, due, remind, status, details, subtasks, priority, groups } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'Title is required' });
  if (due && due < earliestAllowedDue()) return res.status(400).json({ error: 'Due date must be today or later.' });
  if (status === 'Done' && Array.isArray(subtasks) && subtasks.some(s => !s.done))
    return res.status(400).json({ error: 'Finish all subtasks before marking this task Done.' });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      "INSERT INTO tasks (user_id, title, due_date, remind_at, status, details, priority, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, IF(?='Done', NOW(), NULL))",
      [
        userId, title.trim(), due || null, apiDateTimeToDb(remind), status || 'Not started', details || '',
        PRIORITIES.includes(priority) ? priority : 'Medium', status || 'Not started',
      ]
    );
    const taskId = result.insertId;

    if (Array.isArray(subtasks)) {
      for (let i = 0; i < subtasks.length; i++) {
        await conn.query(
          'INSERT INTO subtasks (task_id, title, done, sort_order) VALUES (?, ?, ?, ?)',
          [taskId, subtasks[i].title, subtasks[i].done ? 1 : 0, i]
        );
      }
    }
    if (Array.isArray(groups)) await syncTaskGroups(conn, taskId, userId, groups.map(Number).filter(Number.isInteger));
    await conn.commit();
    const full = await fetchTaskWithSubtasks(taskId, userId);
    res.status(201).json(full);
  } catch (err) {
    await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'Failed to create task' });
  } finally {
    conn.release();
  }
});

// PUT /api/tasks/:id — update a task's fields and replace its subtasks
app.put('/api/tasks/:id', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  const { title, due, remind, status, details, subtasks, priority, groups } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'Title is required' });
  if (status === 'Done' && Array.isArray(subtasks) && subtasks.some(s => !s.done))
    return res.status(400).json({ error: 'Finish all subtasks before marking this task Done.' });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // a new due date can't be in the past (an unchanged, already-late date is fine)
    const [[existing]] = await conn.query('SELECT due_date FROM tasks WHERE id=? AND user_id=? AND deleted_at IS NULL', [taskId, userId]);
    if (!existing) {
      await conn.rollback();
      return res.status(404).json({ error: 'Task not found' });
    }
    if (due && due < earliestAllowedDue() && due !== existing.due_date) {
      await conn.rollback();
      return res.status(400).json({ error: 'Due date must be today or later.' });
    }

    const [result] = await conn.query(
      `UPDATE tasks SET title=?, due_date=?, remind_at=?, status=?, details=?,
              priority = COALESCE(?, priority),
              completed_at = IF(?='Done', COALESCE(completed_at, NOW()), NULL)
        WHERE id=? AND user_id=? AND deleted_at IS NULL`,
      [
        title.trim(), due || null, apiDateTimeToDb(remind), status || 'Not started', details || '',
        PRIORITIES.includes(priority) ? priority : null, status || 'Not started', taskId, userId,
      ]
    );
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'Task not found' });
    }

    // Simplest sync strategy for a personal app: replace all subtasks on every save
    await conn.query('DELETE FROM subtasks WHERE task_id = ?', [taskId]);
    if (Array.isArray(subtasks)) {
      for (let i = 0; i < subtasks.length; i++) {
        await conn.query(
          'INSERT INTO subtasks (task_id, title, done, sort_order) VALUES (?, ?, ?, ?)',
          [taskId, subtasks[i].title, subtasks[i].done ? 1 : 0, i]
        );
      }
    }
    if (Array.isArray(groups)) await syncTaskGroups(conn, taskId, userId, groups.map(Number).filter(Number.isInteger));
    await conn.commit();
    const full = await fetchTaskWithSubtasks(taskId, userId);
    res.json(full);
  } catch (err) {
    await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'Failed to update task' });
  } finally {
    conn.release();
  }
});

// PATCH /api/tasks/:id/status — quick status-only update (used by the card's status dropdown)
app.patch('/api/tasks/:id/status', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  const { status } = req.body;
  try {
    // a task can't be marked Done while it still has unfinished subtasks
    if (status === 'Done') {
      const [[{ open_count }]] = await pool.query(
        'SELECT COUNT(*) AS open_count FROM subtasks s JOIN tasks t ON t.id = s.task_id WHERE s.task_id = ? AND t.user_id = ? AND s.done = 0',
        [taskId, userId]
      );
      if (Number(open_count) > 0) return res.status(400).json({ error: 'Finish all subtasks before marking this task Done.' });
    }
    const [result] = await pool.query(
      "UPDATE tasks SET status=?, completed_at = IF(?='Done', COALESCE(completed_at, NOW()), NULL) WHERE id=? AND user_id=? AND deleted_at IS NULL",
      [status, status, taskId, userId]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Task not found' });
    const full = await fetchTaskWithSubtasks(taskId, userId);
    res.json(full);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// ---------- Trash: deleted tasks are kept for 5 days, then removed for good ----------
const TRASH_DAYS = 5;

async function purgeTrash() {
  try {
    await pool.query(`DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < DATE_SUB(NOW(), INTERVAL ${TRASH_DAYS} DAY)`);
  } catch (err) {
    console.error('Trash cleanup failed:', err.message);
  }
}

// GET /api/tasks/trash — the signed-in user's trashed tasks, with days left before they vanish
app.get('/api/tasks/trash', async (req, res) => {
  const userId = req.session.userId;
  try {
    await purgeTrash();
    const [rows] = await pool.query(
      `SELECT id, TIMESTAMPDIFF(HOUR, NOW(), DATE_ADD(deleted_at, INTERVAL ${TRASH_DAYS} DAY)) AS hours_left
         FROM tasks WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC`,
      [userId]
    );
    const full = await Promise.all(
      rows.map(async r => {
        const t = await fetchTaskWithSubtasks(r.id, userId);
        return t && { ...t, daysLeft: Math.max(0, Math.ceil(Number(r.hours_left) / 24)) };
      })
    );
    res.json(full.filter(Boolean));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load trash' });
  }
});

// DELETE /api/tasks/trash — empty the Trash (permanent)
app.delete('/api/tasks/trash', async (req, res) => {
  try {
    await pool.query('DELETE FROM tasks WHERE user_id = ? AND deleted_at IS NOT NULL', [req.session.userId]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to empty trash' });
  }
});

// DELETE /api/tasks/:id — move a task to the Trash
app.delete('/api/tasks/:id', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  try {
    const [result] = await pool.query(
      'UPDATE tasks SET deleted_at = NOW() WHERE id=? AND user_id=? AND deleted_at IS NULL',
      [taskId, userId]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Task not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

// POST /api/tasks/:id/restore — bring a task back from the Trash
app.post('/api/tasks/:id/restore', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  try {
    const [result] = await pool.query(
      'UPDATE tasks SET deleted_at = NULL WHERE id=? AND user_id=? AND deleted_at IS NOT NULL',
      [taskId, userId]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Task not found in Trash' });
    res.json(await fetchTaskWithSubtasks(taskId, userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to restore task' });
  }
});

// PATCH /api/tasks/:id/due — change only the due date (used by drag-and-drop on the calendar)
app.patch('/api/tasks/:id/due', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  const due = req.body.due;
  const validDate =
    typeof due === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(due) &&
    !Number.isNaN(Date.parse(due + 'T00:00:00Z')) &&
    new Date(due + 'T00:00:00Z').toISOString().slice(0, 10) === due;
  if (!validDate) return res.status(400).json({ error: 'Invalid date.' });
  if (due < earliestAllowedDue()) return res.status(400).json({ error: 'Due date must be today or later.' });
  try {
    const [[own]] = await pool.query('SELECT id FROM tasks WHERE id=? AND user_id=? AND deleted_at IS NULL', [taskId, userId]);
    if (!own) return res.status(404).json({ error: 'Task not found' });
    await pool.query('UPDATE tasks SET due_date=? WHERE id=? AND user_id=?', [due, taskId, userId]);
    res.json(await fetchTaskWithSubtasks(taskId, userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to move task' });
  }
});

// PATCH /api/tasks/:id/subtasks/:subId — tick or untick a single subtask
app.patch('/api/tasks/:id/subtasks/:subId', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  const subId = Number(req.params.subId);
  const done = req.body.done ? 1 : 0;
  try {
    const [[task]] = await pool.query(
      'SELECT status FROM tasks WHERE id=? AND user_id=? AND deleted_at IS NULL',
      [taskId, userId]
    );
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (task.status === 'Done' && !done)
      return res.status(400).json({ error: 'Move this task out of Done before reopening a subtask.' });

    const [[sub]] = await pool.query('SELECT id FROM subtasks WHERE id=? AND task_id=?', [subId, taskId]);
    if (!sub) return res.status(404).json({ error: 'Subtask not found' });

    await pool.query('UPDATE subtasks SET done=? WHERE id=? AND task_id=?', [done, subId, taskId]);

    // ticking a subtask starts the task: "Not started" becomes "Working on it"
    if (done && task.status === 'Not started') {
      await pool.query(
        "UPDATE tasks SET status='Working on it' WHERE id=? AND user_id=? AND status='Not started'",
        [taskId, userId]
      );
    }
    res.json(await fetchTaskWithSubtasks(taskId, userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update subtask' });
  }
});

// DELETE /api/tasks/:id/permanent — delete one trashed task for good (subtasks cascade via FK)
app.delete('/api/tasks/:id/permanent', async (req, res) => {
  const userId = req.session.userId;
  const taskId = Number(req.params.id);
  try {
    const [result] = await pool.query(
      'DELETE FROM tasks WHERE id=? AND user_id=? AND deleted_at IS NOT NULL',
      [taskId, userId]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Task not found in Trash' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

// ---------- Notes: one personal notepad per account ----------
const NOTES_MAX = 20000;
app.use('/api/notes', requireAuth);

// GET /api/notes
app.get('/api/notes', async (req, res) => {
  try {
    const [[row]] = await pool.query('SELECT notes FROM users WHERE id = ?', [req.session.userId]);
    res.json({ notes: (row && row.notes) || '' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load notes' });
  }
});

// PUT /api/notes — replace the saved notes
app.put('/api/notes', async (req, res) => {
  const notes = req.body.notes;
  if (typeof notes !== 'string') return res.status(400).json({ error: 'Notes must be text.' });
  if (notes.length > NOTES_MAX) return res.status(400).json({ error: `Notes are too long (max ${NOTES_MAX} characters).` });
  try {
    await pool.query('UPDATE users SET notes = ? WHERE id = ?', [notes, req.session.userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save notes' });
  }
});

// ---------- Groups: shared calendars ----------
const h = fn => (req, res) => fn(req, res).catch(err => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function isMember(groupId, userId) {
  const [[m]] = await pool.query('SELECT 1 AS ok FROM group_members WHERE group_id=? AND user_id=?', [groupId, userId]);
  return !!m;
}
async function groupFor(groupId, userId) {
  const [[g]] = await pool.query(
    `SELECT g.id, g.name, g.owner_id, g.invite_code,
            (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) AS members
       FROM friend_groups g JOIN group_members m ON m.group_id = g.id AND m.user_id = ?
      WHERE g.id = ?`, [userId, groupId]);
  return g ? { id: g.id, name: g.name, isOwner: g.owner_id === userId, code: g.invite_code, members: Number(g.members) } : null;
}
// Leaving or being removed takes that person's shared tasks off the group right away
async function removeMember(groupId, userId) {
  await pool.query(
    'DELETE gt FROM group_tasks gt JOIN tasks t ON t.id = gt.task_id WHERE gt.group_id=? AND t.user_id=?', [groupId, userId]);
  await pool.query('DELETE FROM group_members WHERE group_id=? AND user_id=?', [groupId, userId]);
}
// Replace which groups a task is shared with (only groups the owner belongs to)
async function syncTaskGroups(conn, taskId, userId, groupIds) {
  await conn.query('DELETE FROM group_tasks WHERE task_id=?', [taskId]);
  if (!groupIds.length) return;
  const [ok] = await conn.query('SELECT group_id FROM group_members WHERE user_id=? AND group_id IN (?)', [userId, groupIds]);
  for (const r of ok) await conn.query('INSERT INTO group_tasks (group_id, task_id) VALUES (?, ?)', [r.group_id, taskId]);
}

app.use('/api/groups', requireAuth);

app.get('/api/groups', h(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT g.id FROM friend_groups g JOIN group_members m ON m.group_id = g.id
      WHERE m.user_id = ? ORDER BY g.created_at, g.id`, [req.session.userId]);
  res.json(await Promise.all(rows.map(r => groupFor(r.id, req.session.userId))));
}));

app.post('/api/groups', h(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name || name.length > 100) return res.status(400).json({ error: 'Please enter a group name.' });
  const uid = req.session.userId;
  for (let i = 0; i < 3; i++) {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    try {
      const [r] = await pool.query('INSERT INTO friend_groups (name, invite_code, owner_id) VALUES (?, ?, ?)', [name, code, uid]);
      await pool.query('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', [r.insertId, uid]);
      return res.status(201).json(await groupFor(r.insertId, uid));
    } catch (err) { if (err.code !== 'ER_DUP_ENTRY') throw err; }
  }
  res.status(500).json({ error: 'Could not create the group.' });
}));

app.post('/api/groups/join', h(async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const [[g]] = await pool.query('SELECT id FROM friend_groups WHERE invite_code=?', [code]);
  if (!g) return res.status(404).json({ error: 'Invite code not found.' });
  await pool.query('INSERT IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)', [g.id, req.session.userId]);
  res.json(await groupFor(g.id, req.session.userId));
}));

app.post('/api/groups/:id/leave', h(async (req, res) => {
  const gid = Number(req.params.id), uid = req.session.userId;
  const g = await groupFor(gid, uid);
  if (!g) return res.status(404).json({ error: 'Group not found.' });
  if (g.isOwner) return res.status(400).json({ error: 'The creator can’t leave. Delete the group instead.' });
  await removeMember(gid, uid);
  res.status(204).end();
}));

app.delete('/api/groups/:id', h(async (req, res) => {
  const g = await groupFor(Number(req.params.id), req.session.userId);
  if (!g || !g.isOwner) return res.status(404).json({ error: 'Group not found.' });
  await pool.query('DELETE FROM friend_groups WHERE id=?', [g.id]);
  res.status(204).end();
}));

app.delete('/api/groups/:id/members/:userId', h(async (req, res) => {
  const gid = Number(req.params.id), target = Number(req.params.userId);
  const g = await groupFor(gid, req.session.userId);
  if (!g || !g.isOwner) return res.status(403).json({ error: 'Only the creator can remove members.' });
  if (target === req.session.userId) return res.status(400).json({ error: 'You can’t remove yourself.' });
  await removeMember(gid, target);
  res.status(204).end();
}));

// Everything a group's calendar shows. Members only.
app.get('/api/groups/:id/calendar', h(async (req, res) => {
  const gid = Number(req.params.id);
  if (!(await isMember(gid, req.session.userId))) return res.status(404).json({ error: 'Group not found.' });
  const [members] = await pool.query(
    'SELECT u.id, u.name FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id=? ORDER BY m.joined_at, u.id', [gid]);
  const [tasks] = await pool.query(
    `SELECT t.id, t.title, t.due_date, t.status, t.details, t.user_id
       FROM group_tasks gt JOIN tasks t ON t.id = gt.task_id
      WHERE gt.group_id=? AND t.deleted_at IS NULL AND t.due_date IS NOT NULL`, [gid]);
  const [events] = await pool.query(
    'SELECT id, title, due_date, details, created_by FROM group_events WHERE group_id=?', [gid]);
  res.json({
    members,
    tasks: tasks.map(t => ({ id: t.id, title: t.title, due: t.due_date, status: t.status, details: t.details || '', ownerId: t.user_id })),
    events: events.map(e => ({ id: e.id, title: e.title, due: e.due_date, details: e.details || '', createdBy: e.created_by })),
  });
}));

// Group events: any member can add; only the member who created an event can edit or delete it
const EVENT_LOCKED_MSG = 'Only the person who created this event can change it.';
function eventInput(req, res) {
  const title = String(req.body.title || '').trim();
  const due = req.body.due;
  if (!title || title.length > 255) { res.status(400).json({ error: 'Please enter a title.' }); return null; }
  if (typeof due !== 'string' || !DATE_RE.test(due)) { res.status(400).json({ error: 'Please pick a date.' }); return null; }
  return { title, due, details: String(req.body.details || '') };
}
app.post('/api/groups/:id/events', h(async (req, res) => {
  const gid = Number(req.params.id);
  if (!(await isMember(gid, req.session.userId))) return res.status(404).json({ error: 'Group not found.' });
  const e = eventInput(req, res); if (!e) return;
  const [r] = await pool.query('INSERT INTO group_events (group_id, created_by, title, due_date, details) VALUES (?,?,?,?,?)',
    [gid, req.session.userId, e.title, e.due, e.details]);
  res.status(201).json({ id: r.insertId });
}));
app.put('/api/groups/:id/events/:eid', h(async (req, res) => {
  const gid = Number(req.params.id), eid = Number(req.params.eid);
  if (!(await isMember(gid, req.session.userId))) return res.status(404).json({ error: 'Group not found.' });
  const [[existing]] = await pool.query('SELECT created_by FROM group_events WHERE id=? AND group_id=?', [eid, gid]);
  if (!existing) return res.status(404).json({ error: 'Event not found.' });
  if (existing.created_by !== req.session.userId) return res.status(403).json({ error: EVENT_LOCKED_MSG });
  const e = eventInput(req, res); if (!e) return;
  await pool.query('UPDATE group_events SET title=?, due_date=?, details=? WHERE id=? AND group_id=?',
    [e.title, e.due, e.details, eid, gid]);
  res.json({ ok: true });
}));
app.delete('/api/groups/:id/events/:eid', h(async (req, res) => {
  const gid = Number(req.params.id), eid = Number(req.params.eid);
  if (!(await isMember(gid, req.session.userId))) return res.status(404).json({ error: 'Group not found.' });
  const [[existing]] = await pool.query('SELECT created_by FROM group_events WHERE id=? AND group_id=?', [eid, gid]);
  if (!existing) return res.status(404).json({ error: 'Event not found.' });
  if (existing.created_by !== req.session.userId) return res.status(403).json({ error: EVENT_LOCKED_MSG });
  await pool.query('DELETE FROM group_events WHERE id=? AND group_id=?', [eid, gid]);
  res.status(204).end();
}));

// Health check
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------- Create the tables on startup (safe to run every time; does nothing if they exist) ----------
async function ensureTables() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id             INT AUTO_INCREMENT PRIMARY KEY,
    name           VARCHAR(100) NOT NULL,
    email          VARCHAR(255) NOT NULL UNIQUE,
    password_hash  VARCHAR(255) NOT NULL,
    notes          MEDIUMTEXT NULL,
    theme          VARCHAR(5) NULL,
    created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);

  await pool.query(`CREATE TABLE IF NOT EXISTS tasks (
    id            INT AUTO_INCREMENT PRIMARY KEY,
    user_id       INT NULL,
    title         VARCHAR(255) NOT NULL,
    due_date      DATE NULL,
    remind_at     DATETIME NULL,
    status        ENUM('Not started','Working on it','Stuck','Done') NOT NULL DEFAULT 'Not started',
    details       TEXT NULL,
    deleted_at    DATETIME NULL,
    priority      ENUM('Low','Medium','High') NOT NULL DEFAULT 'Medium',
    completed_at  DATETIME NULL,
    created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_tasks_user (user_id),
    CONSTRAINT fk_tasks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);

  // databases created before newer features get the new columns automatically
  const addColumnIfMissing = async (table, name, definition) => {
    const [[col]] = await pool.query(
      `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, name]
    );
    if (Number(col.c) > 0) return false;
    await pool.query(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    return true;
  };
  await addColumnIfMissing('users', 'notes', 'MEDIUMTEXT NULL');
  await addColumnIfMissing('users', 'theme', 'VARCHAR(5) NULL');
  await addColumnIfMissing('tasks', 'deleted_at', 'DATETIME NULL');
  await addColumnIfMissing('tasks', 'priority', "ENUM('Low','Medium','High') NOT NULL DEFAULT 'Medium'");
  if (await addColumnIfMissing('tasks', 'completed_at', 'DATETIME NULL')) {
    // tasks finished before this feature: use their last-changed time as the completion time
    await pool.query("UPDATE tasks SET updated_at = updated_at, completed_at = updated_at WHERE status = 'Done' AND completed_at IS NULL");
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS subtasks (
    id            INT AUTO_INCREMENT PRIMARY KEY,
    task_id       INT NOT NULL,
    title         VARCHAR(255) NOT NULL,
    done          TINYINT(1) NOT NULL DEFAULT 0,
    sort_order    INT NOT NULL DEFAULT 0,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);

  // "groups" is a reserved word in MySQL 8, so the table is friend_groups
  await pool.query(`CREATE TABLE IF NOT EXISTS friend_groups (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    invite_code VARCHAR(16) NOT NULL UNIQUE,
    owner_id INT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS group_members (
    group_id INT NOT NULL, user_id INT NOT NULL,
    joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES friend_groups(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS group_tasks (
    group_id INT NOT NULL, task_id INT NOT NULL,
    PRIMARY KEY (group_id, task_id),
    FOREIGN KEY (group_id) REFERENCES friend_groups(id) ON DELETE CASCADE,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS group_events (
    id INT AUTO_INCREMENT PRIMARY KEY,
    group_id INT NOT NULL, created_by INT NULL,
    title VARCHAR(255) NOT NULL, due_date DATE NOT NULL, details TEXT NULL,
    FOREIGN KEY (group_id) REFERENCES friend_groups(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB`);
}

const PORT = process.env.PORT || 3000;
ensureTables()
  .then(async () => {
    await purgeTrash();
    setInterval(purgeTrash, 60 * 60 * 1000); // hourly cleanup of tasks trashed more than 5 days ago
    app.listen(PORT, () => {
      console.log(`Tendly server running at http://localhost:${PORT}`);
    });
  })
  .catch(err => {
    console.error('Could not set up the database tables:', err.message);
    process.exit(1);
  });