const sqlite3 = require('sqlite3').verbose();

const db = new sqlite3.Database('./negotiations.db');

// Create table if not exists with all required columns
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS negotiations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      buyer_email TEXT,
      supplier_email TEXT,
      target_details TEXT,        -- JSON string
      chat_history TEXT,          -- JSON stringified array
      status TEXT,                -- 'active', 'concluded'
      created_at TEXT,            -- ISO timestamp
      updated_at TEXT,            -- ISO timestamp
      dashboard_code TEXT DEFAULT '',
      negotiation_mode TEXT DEFAULT '',
      stage INTEGER DEFAULT 1
    )
  `);

  // Migration: add missing columns to existing databases
  const migrations = [
    `ALTER TABLE negotiations ADD COLUMN dashboard_code TEXT DEFAULT ''`,
    `ALTER TABLE negotiations ADD COLUMN negotiation_mode TEXT DEFAULT ''`,
    `ALTER TABLE negotiations ADD COLUMN stage INTEGER DEFAULT 1`
  ];
  for (const sql of migrations) {
    db.run(sql, (err) => {
      // Ignore "duplicate column" errors — means column already exists
    });
  }
});

module.exports = db;
