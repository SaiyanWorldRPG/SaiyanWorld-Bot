// =============================================================================
// tradeDb.js — Persistência PostgreSQL (Railway) para Trocas + Anti-Burlagem
// =============================================================================
const { Pool } = require("pg");

let pool = null;

function createPool() {
  if (!process.env.DATABASE_URL) {
    console.warn("[TradeDB] DATABASE_URL nao configurada. Sistema de trocas desativado.");
    return null;
  }

  const url = process.env.DATABASE_URL;
  const isInternal =
    url.includes(".railway.internal") ||
    url.includes("localhost") ||
    url.includes("127.0.0.1");

  return new Pool({
    connectionString: url,
    ssl: isInternal ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  });
}

function getPool() {
  if (!pool) pool = createPool();
  return pool;
}

function isReady() {
  return Boolean(getPool());
}

async function initSchema() {
  const p = getPool();
  if (!p) return false;

  await p.query(`
    CREATE TABLE IF NOT EXISTS trade_saves (
      save_id        TEXT PRIMARY KEY,
      token          TEXT NOT NULL,
      public_id      TEXT NOT NULL DEFAULT '00000',
      trainer_name   TEXT NOT NULL DEFAULT 'Trainer',
      seq            INTEGER NOT NULL DEFAULT 0,
      nonce          TEXT NOT NULL DEFAULT '',
      locked         BOOLEAN NOT NULL DEFAULT FALSE,
      lock_reason    TEXT,
      resync_allowed BOOLEAN NOT NULL DEFAULT FALSE,
      last_create_at BIGINT NOT NULL DEFAULT 0,
      last_play_time INTEGER NOT NULL DEFAULT 0,
      last_badges    INTEGER NOT NULL DEFAULT 0,
      created_at     BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      updated_at     BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_trade_saves_public_id ON trade_saves (public_id);

    CREATE TABLE IF NOT EXISTS trade_offers (
      code              TEXT PRIMARY KEY,
      status            TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | MATCHED | COMPLETED | CANCELED
      creator_save_id   TEXT NOT NULL,
      creator_public_id TEXT NOT NULL,
      creator_name      TEXT NOT NULL,
      creator_play_time INTEGER NOT NULL DEFAULT 0,
      pokemon_a         JSONB NOT NULL,
      partner_save_id   TEXT,
      partner_public_id TEXT,
      partner_name      TEXT,
      partner_play_time INTEGER NOT NULL DEFAULT 0,
      pokemon_b         JSONB,
      created_at        BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      matched_at        BIGINT,
      completed_at      BIGINT,
      expires_at        BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_trade_offers_creator ON trade_offers (creator_save_id, status);
    CREATE INDEX IF NOT EXISTS idx_trade_offers_status  ON trade_offers (status);

    CREATE TABLE IF NOT EXISTS trade_custody (
      uid           TEXT PRIMARY KEY,
      kind          TEXT NOT NULL, -- POKEMON | DIABLO
      owner_save_id TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'OWNED', -- OWNED | IN_ESCROW
      offer_code    TEXT,
      updated_at    BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_trade_custody_offer ON trade_custody (offer_code);

    CREATE TABLE IF NOT EXISTS trade_logs (
      id                BIGSERIAL PRIMARY KEY,
      event_type        TEXT NOT NULL, -- CREATE | ACCEPT | COMPLETE | CANCEL | ADMIN_CANCEL | UNLOCK | ALERT
      code              TEXT,
      actor_save_id     TEXT,
      partner_save_id   TEXT,
      partner_play_time INTEGER NOT NULL DEFAULT 0,
      summary           TEXT,
      created_at        BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_trade_logs_actor ON trade_logs (actor_save_id, event_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_trade_logs_code  ON trade_logs (code);
  `);

  console.log("[TradeDB] Schema PostgreSQL pronto.");
  return true;
}

async function withTransaction(fn) {
  const p = getPool();
  if (!p) throw new Error("Banco de dados de trocas indisponivel.");
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

// =============================================================================
// CONSULTAS DE STAFF (USADAS PELO BOT DO DISCORD)
// =============================================================================
async function getTradeReport(query) {
  const p = getPool();
  if (!p) return { ok: false, error: "PostgreSQL nao configurado." };

  const raw = String(query || "").trim();
  const up = raw.toUpperCase();

  // 1. Consulta por código de oferta (ex: TR-7K2M)
  if (up.startsWith("TR-")) {
    const offerRes = await p.query("SELECT * FROM trade_offers WHERE code = $1", [up]);
    const logsRes = await p.query(
      "SELECT * FROM trade_logs WHERE code = $1 ORDER BY created_at DESC LIMIT 10",
      [up]
    );
    return {
      ok: true,
      mode: "offer",
      offer: offerRes.rows[0] || null,
      logs: logsRes.rows
    };
  }

  // 2. Consulta por save_id ou public_id
  const paddedId = /^\d{1,5}$/.test(raw) ? raw.padStart(5, "0") : null;
  const savesRes = paddedId
    ? await p.query("SELECT * FROM trade_saves WHERE public_id = $1 ORDER BY updated_at DESC LIMIT 5", [paddedId])
    : await p.query("SELECT * FROM trade_saves WHERE save_id = $1 LIMIT 1", [raw]);

  if (savesRes.rows.length === 0) {
    return { ok: true, mode: "save", saves: [], offers: [], logs: [] };
  }

  const saveIds = savesRes.rows.map((s) => s.save_id);
  const offersRes = await p.query(
    `SELECT code, status, creator_save_id, partner_save_id, creator_name, partner_name, created_at
     FROM trade_offers
     WHERE creator_save_id = ANY($1) OR partner_save_id = ANY($1)
     ORDER BY created_at DESC LIMIT 8`,
    [saveIds]
  );
  const logsRes = await p.query(
    `SELECT event_type, code, actor_save_id, summary, created_at
     FROM trade_logs
     WHERE actor_save_id = ANY($1)
     ORDER BY created_at DESC LIMIT 10`,
    [saveIds]
  );

  return {
    ok: true,
    mode: "save",
    saves: savesRes.rows,
    offers: offersRes.rows,
    logs: logsRes.rows
  };
}

async function unlockSave(target, staffTag) {
  const p = getPool();
  if (!p) return { ok: false, error: "PostgreSQL nao configurado." };

  const raw = String(target || "").trim();
  const isPublicId = /^\d{1,5}$/.test(raw);
  const lookupVal = isPublicId ? raw.padStart(5, "0") : raw;

  return withTransaction(async (client) => {
    const res = isPublicId
      ? await client.query("SELECT * FROM trade_saves WHERE public_id = $1 FOR UPDATE", [lookupVal])
      : await client.query("SELECT * FROM trade_saves WHERE save_id = $1 FOR UPDATE", [lookupVal]);

    if (res.rows.length === 0) {
      return { ok: false, error: `Nenhum save encontrado para \`${lookupVal}\`.` };
    }
    if (res.rows.length > 1) {
      const list = res.rows.map((r) => `\`${r.save_id}\` (${r.trainer_name}, locked=${r.locked})`).join("\n");
      return {
        ok: false,
        error: `Mais de um save usa o Public ID \`${lookupVal}\`. Informe o \`save_id\` exato:\n${list}`
      };
    }

    const row = res.rows[0];
    await client.query(
      `UPDATE trade_saves
       SET locked = FALSE, lock_reason = NULL, resync_allowed = TRUE, updated_at = $2
       WHERE save_id = $1`,
      [row.save_id, Math.floor(Date.now() / 1000)]
    );

    await client.query(
      `INSERT INTO trade_logs (event_type, actor_save_id, summary)
       VALUES ('UNLOCK', $1, $2)`,
      [row.save_id, `Destravado por ${staffTag} (resync unico liberado)`]
    );

    return { ok: true, save: row };
  });
}

async function adminCancelOffer(code, staffTag) {
  const p = getPool();
  if (!p) return { ok: false, error: "PostgreSQL nao configurado." };

  const up = String(code || "").trim().toUpperCase();
  return withTransaction(async (client) => {
    const res = await client.query("SELECT * FROM trade_offers WHERE code = $1 FOR UPDATE", [up]);
    if (res.rows.length === 0) {
      return { ok: false, error: `Oferta \`${up}\` nao encontrada.` };
    }

    const offer = res.rows[0];
    if (offer.status === "COMPLETED" || offer.status === "CANCELED") {
      return { ok: false, error: `Oferta \`${up}\` ja esta com status \`${offer.status}\`.` };
    }

    await client.query("UPDATE trade_offers SET status = 'CANCELED' WHERE code = $1", [up]);

    // Libera custódia que estava presa no escrow desta oferta
    if (offer.status === "OPEN") {
      await client.query(
        `UPDATE trade_custody
         SET status = 'OWNED', owner_save_id = $2, offer_code = NULL, updated_at = $3
         WHERE offer_code = $1`,
        [up, offer.creator_save_id, Math.floor(Date.now() / 1000)]
      );
    } else if (offer.status === "MATCHED") {
      // Se já tinha dado MATCH, devolve custódia do pokemon_b para o partner_save_id
      await client.query(
        `UPDATE trade_custody
         SET status = 'OWNED', owner_save_id = $2, offer_code = NULL, updated_at = $3
         WHERE offer_code = $1`,
        [up, offer.partner_save_id || offer.creator_save_id, Math.floor(Date.now() / 1000)]
      );
    }

    await client.query(
      `INSERT INTO trade_logs (event_type, code, actor_save_id, summary)
       VALUES ('ADMIN_CANCEL', $1, $2, $3)`,
      [up, offer.creator_save_id, `Cancelado por ${staffTag} (status anterior: ${offer.status})`]
    );

    return { ok: true, offer };
  });
}

module.exports = {
  getPool,
  isReady,
  initSchema,
  withTransaction,
  getTradeReport,
  unlockSave,
  adminCancelOffer
};
