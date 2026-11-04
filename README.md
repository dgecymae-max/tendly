# Tendly — with MySQL

Your task organizer, now backed by a real MySQL database instead of
in-browser memory. Data survives refreshes, browser restarts, and works
the same from any device that can reach the server.

## Architecture

```
Browser (tendly.html + tendly.css)
        │  fetch() calls to /api/...
        ▼
Node.js + Express server (server.js)
        │  SQL queries via mysql2
        ▼
MySQL / MariaDB database (tendly_db)
```

The frontend no longer stores tasks in a JS array — every add, edit,
status change, and delete calls the API, which writes to MySQL.
Reloading the page re-fetches the current state from the database.

## 1. Install prerequisites

You need **Node.js 18+** and a **MySQL or MariaDB server**.

- Node: https://nodejs.org
- MySQL: https://dev.mysql.com/downloads/  (or MariaDB, which is drop-in compatible)

## 2. Create the database

With your MySQL server running:

```bash
mysql -u root -p < schema.sql
```

This creates the `tendly_db` database, the `tasks` and `subtasks` tables,
and seeds it with the same demo tasks the app shipped with.

Then create a dedicated app user (recommended — don't use root in the app):

```sql
CREATE USER 'tendly'@'localhost' IDENTIFIED BY 'choose_a_real_password';
GRANT ALL PRIVILEGES ON tendly_db.* TO 'tendly'@'localhost';
FLUSH PRIVILEGES;
```

## 3. Configure the server

Copy the example env file and fill in your real credentials:

```bash
cp .env.example .env
```

```
DB_HOST=localhost
DB_PORT=3306
DB_USER=tendly
DB_PASSWORD=choose_a_real_password
DB_NAME=tendly_db
PORT=3000
```

## 4. Install dependencies and run

```bash
npm install
npm start
```

Then open **http://localhost:3000** in your browser (desktop or mobile —
if testing on your phone, use your computer's LAN IP instead of
`localhost`, e.g. `http://192.168.1.23:3000`, and make sure port 3000
is reachable on your network).

## API reference

| Method | Route                     | Purpose                                  |
|--------|---------------------------|-------------------------------------------|
| GET    | `/api/tasks`               | List all tasks with nested subtasks       |
| POST   | `/api/tasks`                | Create a task                             |
| PUT    | `/api/tasks/:id`            | Update a task's fields + replace subtasks |
| PATCH  | `/api/tasks/:id/status`     | Quick status-only update                  |
| DELETE | `/api/tasks/:id`            | Delete a task (subtasks cascade)          |
| GET    | `/api/health`               | Confirms the DB connection is alive       |

## Notes

- If the server or database isn't reachable, the app shows a red banner
  at the top rather than failing silently — check that both `mysqld` and
  `node server.js` are running.
- Deploying publicly (not just on your own LAN) means putting this behind
  HTTPS and adding authentication — right now anyone who can reach the
  server can read/edit/delete tasks. Ask if you'd like help adding a
  login step.
