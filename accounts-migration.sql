-- Tendly: add user accounts
-- Run ONCE against your existing database:
--   mysql -u root -p < accounts-migration.sql

USE tendly_db;

CREATE TABLE IF NOT EXISTS users (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  name           VARCHAR(100) NOT NULL,
  email          VARCHAR(255) NOT NULL UNIQUE,
  password_hash  VARCHAR(255) NOT NULL,
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- Nullable on purpose: your existing tasks (including the seed data) keep working.
-- The server assigns tasks with user_id IS NULL to the first account that registers.
ALTER TABLE tasks
  ADD COLUMN user_id INT NULL AFTER id,
  ADD INDEX idx_tasks_user (user_id),
  ADD CONSTRAINT fk_tasks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;