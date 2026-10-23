-- Migration 005: Add attempt_count to telegram_connections for brute-force protection
-- Safe, reversible migration for BucksLink Milestone 5A Security Remediation.

ALTER TABLE telegram_connections 
  ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0;
