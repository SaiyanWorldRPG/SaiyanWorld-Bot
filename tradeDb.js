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

let dbReady = false;

function isReady() {
  return dbReady;
}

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

async function initSchema() {
  await initTradeDb();
  dbReady = true;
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

async function getTradeReport(rawQuery) {
  const q = String(rawQuery || "").trim();
  if (!q) return { ok: false, error: "Informe um codigo, PUBLIC_ID ou SAVE_ID." };

  const upper = q.toUpperCase();
  if (upper.startsWith("TR-")) {
    const offerQ = await pool.query(
      `SELECT o.code, o.status, o.creator_save AS creator_save_id,
              o.partner_save AS partner_save_id, o.pokemon_a, o.pokemon_b,
              c.trainer_name AS creator_name, c.public_id AS creator_public_id,
              p.trainer_name AS partner_name, p.public_id AS partner_public_id
       FROM trade_offers o
       JOIN trade_players c ON c.save_id = o.creator_save
       LEFT JOIN trade_players p ON p.save_id = o.partner_save
       WHERE o.code = $1`,
      [upper]
    );
    const logsQ = await pool.query(
      `SELECT action AS event_type, code, details::text AS summary, created_at
       FROM trade_audit_log
       WHERE code = $1
       ORDER BY created_at DESC LIMIT 10`,
      [upper]
    );
    return { ok: true, mode: "offer", offer: offerQ.rows[0] || null, logs: logsQ.rows };
  }

  const savesQ = await pool.query(
    `SELECT save_id, public_id, trainer_name, last_seq AS seq,
            false AS locked, NULL::text AS lock_reason, false AS resync_allowed
     FROM trade_players
     WHERE save_id = $1 OR public_id = $2
     ORDER BY updated_at DESC LIMIT 10`,
    [q, q.padStart(5, "0")]
  );
  const saveIds = savesQ.rows.map((r) => r.save_id);

  let offers = [];
  let logs = [];
  if (saveIds.length > 0) {
    const offersQ = await pool.query(
      `SELECT o.code, o.status,
              c.trainer_name AS creator_name, p.trainer_name AS partner_name
       FROM trade_offers o
       JOIN trade_players c ON c.save_id = o.creator_save
       LEFT JOIN trade_players p ON p.save_id = o.partner_save
       WHERE o.creator_save = ANY($1::text[]) OR o.partner_save = ANY($1::text[])
       ORDER BY o.created_at DESC LIMIT 10`,
      [saveIds]
    );
    offers = offersQ.rows;

    const logsQ = await pool.query(
      `SELECT action AS event_type, code, details::text AS summary, created_at
       FROM trade_audit_log
       WHERE save_id = ANY($1::text[])
       ORDER BY created_at DESC LIMIT 10`,
      [saveIds]
    );
    logs = logsQ.rows;
  }

  return { ok: true, mode: "save", saves: savesQ.rows, offers, logs };
}

async function unlockSave(rawQuery, staffTag) {
  const q = String(rawQuery || "").trim();
  const res = await pool.query(
    `SELECT save_id, public_id, trainer_name
     FROM trade_players
     WHERE save_id = $1 OR public_id = $2
     LIMIT 1`,
    [q, q.padStart(5, "0")]
  );
  if (res.rowCount === 0) {
    return { ok: false, error: `Save \`${q}\` nao encontrado.` };
  }
  const save = res.rows[0];
  await pool.query(
    `UPDATE trade_players SET last_seq = 0, last_nonce = '', updated_at = NOW() WHERE save_id = $1`,
    [save.save_id]
  );
  await pool.query(
    `INSERT INTO trade_audit_log (action, save_id, details) VALUES ('unlocktrade', $1, $2::jsonb)`,
    [save.save_id, JSON.stringify({ staff: staffTag })]
  );
  return { ok: true, save };
}

async function adminCancelOffer(rawCode, staffTag) {
  const code = String(rawCode || "").trim().toUpperCase();
  const offerQ = await pool.query(
    `SELECT o.code, o.status, o.creator_save, o.pokemon_a,
            c.trainer_name AS creator_name, c.public_id AS creator_public_id
     FROM trade_offers o
     JOIN trade_players c ON c.save_id = o.creator_save
     WHERE o.code = $1`,
    [code]
  );
  if (offerQ.rowCount === 0) {
    return { ok: false, error: `Oferta \`${code}\` nao encontrada.` };
  }
  const offer = offerQ.rows[0];
  await pool.query(
    `UPDATE trade_offers SET status = 'CANCELED', updated_at = $2 WHERE code = $1`,
    [code, Math.floor(Date.now() / 1000)]
  );
  await pool.query(
    `INSERT INTO trade_audit_log (code, action, save_id, details) VALUES ($1, 'canceltrade', $2, $3::jsonb)`,
    [code, offer.creator_save, JSON.stringify({ staff: staffTag, prev_status: offer.status })]
  );
  return { ok: true, offer };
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
