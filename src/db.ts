import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coupons (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('percentage', 'fixed')),
  value_int INTEGER NOT NULL CHECK (
    (type = 'percentage' AND value_int >= 1 AND value_int <= 10000) OR
    (type = 'fixed' AND value_int >= 1 AND value_int <= 1000000000)
  ),
  starts_at TEXT,
  expires_at TEXT NOT NULL,
  max_total_uses INTEGER NOT NULL CHECK (max_total_uses >= 1),
  max_uses_per_user INTEGER NOT NULL CHECK (max_uses_per_user >= 1 AND max_uses_per_user <= max_total_uses),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_total_uses),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (starts_at IS NULL OR expires_at > starts_at)
);

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  order_total_cents INTEGER NOT NULL CHECK (order_total_cents >= 0 AND order_total_cents <= 1000000000),
  total_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_discount_cents >= 0 AND total_discount_cents <= order_total_cents),
  has_percentage_coupon INTEGER NOT NULL DEFAULT 0 CHECK (has_percentage_coupon IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redemptions (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  coupon_id TEXT NOT NULL,
  coupon_code TEXT NOT NULL,
  coupon_type TEXT NOT NULL CHECK (coupon_type IN ('percentage', 'fixed')),
  coupon_value_int INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  discount_cents INTEGER NOT NULL CHECK (discount_cents >= 0),
  redeemed_at TEXT NOT NULL,
  UNIQUE (order_id, coupon_id),
  FOREIGN KEY (order_id) REFERENCES orders(order_id) ON DELETE RESTRICT,
  FOREIGN KEY (coupon_id) REFERENCES coupons(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_redemptions_coupon_user ON redemptions (coupon_id, user_id);
CREATE INDEX IF NOT EXISTS idx_redemptions_order_id ON redemptions (order_id);
CREATE INDEX IF NOT EXISTS idx_redemptions_user_id ON redemptions (user_id);
CREATE INDEX IF NOT EXISTS idx_redemptions_coupon_code ON redemptions (coupon_code);
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, {
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    timeout: 5000,
  });

  // WAL + busy_timeout + FULL durability ensure safe concurrent readers/writers across processes.
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
  }

  db.exec(SCHEMA_SQL);
  return db;
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const maybe = error as { errcode?: unknown; code?: unknown; message?: unknown };
  // SQLITE_BUSY = 5, SQLITE_LOCKED = 6 (extended codes share low byte 5/6)
  if (typeof maybe.errcode === "number") {
    const primaryCode = maybe.errcode & 0xff;
    if (primaryCode === 5 || primaryCode === 6) {
      return true;
    }
  }
  return (
    typeof maybe.message === "string" &&
    (maybe.message.includes("SQLITE_BUSY") || maybe.message.includes("database is locked"))
  );
}

/**
 * Executes `fn` inside a `BEGIN IMMEDIATE` transaction so SQLite acquires the
 * write lock before any reads, preventing check-then-act races and upgrade deadlocks.
 */
export function withImmediateTransaction<T>(
  db: DatabaseSync,
  fn: () => T,
  maxRetries = 3,
): T {
  let attempt = 0;
  while (true) {
    let begun = false;
    try {
      db.exec("BEGIN IMMEDIATE;");
      begun = true;
      const result = fn();
      db.exec("COMMIT;");
      return result;
    } catch (error) {
      if (begun) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // SQLite may have already rolled back on fatal error.
        }
      }
      if (isBusyError(error) && attempt < maxRetries) {
        attempt += 1;
        continue;
      }
      throw error;
    }
  }
}
