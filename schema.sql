-- Tendly database schema
-- Run this once against your MySQL/MariaDB server:
--   mysql -u root -p < schema.sql
--
-- This version already includes user accounts. If you already have a
-- tendly_db with tasks in it, DON'T run this file; run accounts-migration.sql instead.

CREATE DATABASE IF NOT EXISTS tendly_db
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

USE tendly_db;

CREATE TABLE IF NOT EXISTS users (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  name           VARCHAR(100) NOT NULL,
  email          VARCHAR(255) NOT NULL UNIQUE,
  password_hash  VARCHAR(255) NOT NULL,
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS tasks (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  user_id       INT NULL,
  title         VARCHAR(255) NOT NULL,
  due_date      DATE NULL,
  remind_at     DATETIME NULL,
  status        ENUM('Not started','Working on it','Stuck','Done') NOT NULL DEFAULT 'Not started',
  details       TEXT NULL,
  deleted_at    DATETIME NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_tasks_user (user_id),
  CONSTRAINT fk_tasks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS subtasks (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  task_id       INT NOT NULL,
  title         VARCHAR(255) NOT NULL,
  done          TINYINT(1) NOT NULL DEFAULT 0,
  sort_order    INT NOT NULL DEFAULT 0,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Seed data matching the demo tasks from the app, so it isn't empty on first run.
-- These have no owner yet (user_id is NULL); the first account you create inherits them.
INSERT INTO tasks (title, due_date, remind_at, status, details) VALUES
  ('Finalize investor deck', '2026-07-24', '2026-07-23 09:00:00', 'Stuck', 'Pull final numbers from finance before formatting.'),
  ('Update onboarding flow', '2026-07-25', NULL, 'Working on it', ''),
  ('QA regression pass', '2026-07-26', NULL, 'Done', ''),
  ('Sync with design team', '2026-07-16', '2026-07-16 10:00:00', 'Not started', ''),
  ('Ship v2.3 release notes', '2026-07-31', NULL, 'Not started', ''),
  ('Draft pricing page copy', '2026-07-20', NULL, 'Done', ''),
  ('Record product demo video', '2026-07-22', NULL, 'Done', '');

INSERT INTO subtasks (task_id, title, done, sort_order) VALUES
  (1, 'Get Q2 numbers from finance', 1, 0),
  (1, 'Update market sizing slide', 0, 1),
  (1, 'Proofread with Sarah', 0, 2),
  (2, 'Wireframe new steps', 1, 0),
  (2, 'Build in Figma', 0, 1);