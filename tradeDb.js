const { Pool } = require("pg");
const crypto = require("crypto");

if (!process.env.DATABASE_URL) {
  console.warn("[tradeDb] DATABASE_URL nao definida nas variaveis de ambiente.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on("error", (err) => {
  console.error("[tradeDb] Erro inesperado no pool PostgreSQL:", err.message);
});

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function timingSafeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || "").toLowerCase(), "utf8");
  const bufB = Buffer.from(String(b || "").toLowerCase(), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateNonce() {
  return crypto.randomBytes(12).toString("hex");
}

async function initTradeDb() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS trade_players (
        save_id       TEXT PRIMARY KEY,
        public_id     TEXT NOT NULL,
        trainer_name  TEXT NOT NULL,
        token_hash    TEXT NOT NULL,
        last_seq      BIGINT NOT NULL DEFAULT 0,
        last_nonce    TEXT NOT NULL DEFAULT '',
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS trade_offers (
        code          TEXT PRIMARY KEY,
        creator_save  TEXT NOT NULL REFERENCES trade_players(save_id),
        partner_save  TEXT REFERENCES trade_players(save_id),
        partner_name  TEXT,
        status        TEXT NOT NULL DEFAULT 'OPEN',
        pokemon_a     JSONB NOT NULL,
        pokemon_b     JSONB,
        created_at    BIGINT NOT NULL,
        updated_at    BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_trade_offers_creator ON trade_offers(creator_save);
      CREATE INDEX IF NOT EXISTS idx_trade_offers_status  ON trade_offers(status);

      CREATE TABLE IF NOT EXISTS trade_audit_log (
        id            BIGSERIAL PRIMARY KEY,
        code          TEXT,
        action        TEXT NOT NULL,
        save_id       TEXT NOT NULL,
        details       JSONB,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  } finally {
    client.release();
  }
}

async function generateUniqueTradeCode(client) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 25; attempt++) {
    let suffix = "";
    for (let i = 0; i < 6; i++) {
      suffix += alphabet[crypto.randomInt(0, alphabet.length)];
    }
    const code = `TR-${suffix}`;
    const existing = await client.query("SELECT 1 FROM trade_offers WHERE code = $1", [code]);
    if (existing.rowCount === 0) return code;
  }
  throw new Error("Nao foi possivel gerar um codigo unico de troca.");
}

module.exports = {
  pool,
  initTradeDb,
  initSchema,
  isReady,
  getTradeReport,
  unlockSave,
  adminCancelOffer,
  sha256Hex,
  timingSafeEqualHex,
  generateNonce,
  generateUniqueTradeCode,
};