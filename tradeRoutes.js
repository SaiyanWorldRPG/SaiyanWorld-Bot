const express = require("express");
const {
  pool,
  sha256Hex,
  timingSafeEqualHex,
  generateNonce,
  generateUniqueTradeCode,
} = require("./tradeDb");

const router = express.Router();

const API_SECRET = process.env.TRADE_API_SECRET || "";
const MAX_TS_DRIFT_SECONDS = 300; // 5 minutos de tolerancia de relogio

function extractAuth(req) {
  const src = req.method === "GET" ? req.query : req.body || {};
  return {
    save_id: String(src.save_id || "").trim(),
    token: String(src.token || "").trim(),
    seq: Number.parseInt(src.seq ?? "0", 10),
    nonce: String(src.nonce || "").trim(),
    ts: Number.parseInt(src.ts ?? "0", 10),
    sig: String(src.sig || "").trim(),
    badges: Number.parseInt(src.badges ?? "0", 10) || 0,
    play_time: Number.parseInt(src.play_time ?? "0", 10) || 0,
  };
}

function verifySignature({ action, auth, code = "", pkmn_uid = "" }) {
  if (!API_SECRET) {
    return { ok: false, error: "TRADE_API_SECRET nao configurado no servidor." };
  }
  if (!auth.save_id || auth.token.length < 16 || !auth.sig) {
    return { ok: false, error: "Credenciais de troca invalidas." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(auth.ts) || Math.abs(nowSec - auth.ts) > MAX_TS_DRIFT_SECONDS) {
    return { ok: false, error: "Requisicao expirada. Verifique o relogio do dispositivo." };
  }

  const canonical = [
    action,
    auth.save_id,
    auth.token,
    Number.isFinite(auth.seq) ? auth.seq : 0,
    auth.nonce,
    String(code || "").trim().toUpperCase(),
    String(pkmn_uid || ""),
    auth.ts,
    API_SECRET,
  ].join("|");

  const expected = sha256Hex(canonical);
  if (!timingSafeEqualHex(auth.sig, expected)) {
    return { ok: false, error: "Assinatura SHA-256 invalida." };
  }
  return { ok: true };
}

// Garante identidade do save e bloqueia rollback de backup
async function authenticatePlayer(client, auth, { publicId = "00000", trainerName = "Trainer" } = {}) {
  const tokenHash = sha256Hex(auth.token);
  const res = await client.query(
    `SELECT save_id, token_hash, last_seq, last_nonce FROM trade_players WHERE save_id = $1 FOR UPDATE`,
    [auth.save_id]
  );

  if (res.rowCount === 0) {
    await client.query(
      `INSERT INTO trade_players (save_id, public_id, trainer_name, token_hash, last_seq, last_nonce)
       VALUES ($1, $2, $3, $4, 0, '')`,
      [auth.save_id, String(publicId || "00000"), String(trainerName || "Trainer"), tokenHash]
    );
    return { ok: true, lastSeq: 0, lastNonce: "" };
  }

  const row = res.rows[0];
  if (!timingSafeEqualHex(row.token_hash, tokenHash)) {
    return { ok: false, error: "Token do save nao confere com o registro do servidor." };
  }

  const serverSeq = Number(row.last_seq || 0);
  if (auth.seq < serverSeq) {
    return {
      ok: false,
      error: `Rollback de save detectado (seq enviado ${auth.seq} < servidor ${serverSeq}).`,
    };
  }
  if (auth.seq === serverSeq && auth.nonce && auth.nonce === row.last_nonce) {
    return { ok: false, error: "Nonce duplicado (replay bloqueado)." };
  }

  await client.query(
    `UPDATE trade_players
     SET public_id = COALESCE(NULLIF($2, ''), public_id),
         trainer_name = COALESCE(NULLIF($3, ''), trainer_name),
         updated_at = NOW()
     WHERE save_id = $1`,
    [auth.save_id, String(publicId || ""), String(trainerName || "")]
  );

  return { ok: true, lastSeq: serverSeq, lastNonce: row.last_nonce || "" };
}

async function advancePlayerSeq(client, saveId) {
  const nextNonce = generateNonce();
  const res = await client.query(
    `UPDATE trade_players
     SET last_seq = last_seq + 1,
         last_nonce = $2,
         updated_at = NOW()
     WHERE save_id = $1
     RETURNING last_seq, last_nonce`,
    [saveId, nextNonce]
  );
  return {
    next_seq: Number(res.rows[0].last_seq),
    next_nonce: res.rows[0].last_nonce,
  };
}

async function writeAudit(client, code, action, saveId, details) {
  await client.query(
    `INSERT INTO trade_audit_log (code, action, save_id, details) VALUES ($1, $2, $3, $4::jsonb)`,
    [code || null, action, saveId, JSON.stringify(details || {})]
  );
}

// POST /trade/create
router.post("/create", async (req, res) => {
  const auth = extractAuth(req);
  const pokemon = req.body?.pokemon;
  const pkmnUid = String(pokemon?.uid || "");

  const sigCheck = verifySignature({ action: "create", auth, pkmn_uid: pkmnUid });
  if (!sigCheck.ok) return res.status(401).json({ ok: false, error: sigCheck.error });

  if (!pokemon || typeof pokemon !== "object" || !pokemon.species || !pkmnUid) {
    return res.status(400).json({ ok: false, error: "Dados do Lutador invalidos." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const playerCheck = await authenticatePlayer(client, auth, {
      publicId: req.body?.public_id,
      trainerName: req.body?.trainer_name,
    });
    if (!playerCheck.ok) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: playerCheck.error });
    }

    const code = await generateUniqueTradeCode(client);
    const nowSec = Math.floor(Date.now() / 1000);

    await client.query(
      `INSERT INTO trade_offers (code, creator_save, status, pokemon_a, created_at, updated_at)
       VALUES ($1, $2, 'OPEN', $3::jsonb, $4, $4)`,
      [code, auth.save_id, JSON.stringify(pokemon), nowSec]
    );

    const sync = await advancePlayerSeq(client, auth.save_id);
    await writeAudit(client, code, "create", auth.save_id, { uid: pkmnUid, species: pokemon.species });
    await client.query("COMMIT");

    return res.json({ ok: true, code, ...sync });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[/trade/create]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao criar oferta." });
  } finally {
    client.release();
  }
});

// GET /trade/lookup?code=TR-XXXXXX&save_id=...
router.get("/lookup", async (req, res) => {
  const auth = extractAuth(req);
  const code = String(req.query?.code || "").trim().toUpperCase();

  const sigCheck = verifySignature({ action: "lookup", auth, code });
  if (!sigCheck.ok) return res.status(401).json({ ok: false, error: sigCheck.error });
  if (!code) return res.status(400).json({ ok: false, error: "Codigo ausente." });

  try {
    const q = await pool.query(
      `SELECT o.code, o.creator_save, o.status, o.pokemon_a, o.created_at,
              p.trainer_name, p.public_id
       FROM trade_offers o
       JOIN trade_players p ON p.save_id = o.creator_save
       WHERE o.code = $1`,
      [code]
    );
    if (q.rowCount === 0) {
      return res.status(404).json({ ok: false, error: "Oferta nao encontrada." });
    }
    const row = q.rows[0];
    return res.json({
      ok: true,
      offer: {
        code: row.code,
        status: row.status,
        is_own_offer: row.creator_save === auth.save_id,
        trainer_name: row.trainer_name,
        public_id: row.public_id,
        pokemon: row.pokemon_a,
        created_at: Number(row.created_at),
      },
    });
  } catch (err) {
    console.error("[/trade/lookup]", err);
    return res.status(500).json({ ok: false, error: "Erro ao consultar oferta." });
  }
});

// POST /trade/accept
router.post("/accept", async (req, res) => {
  const auth = extractAuth(req);
  const code = String(req.body?.code || "").trim().toUpperCase();
  const pokemonB = req.body?.pokemon;
  const pkmnUid = String(pokemonB?.uid || "");

  const sigCheck = verifySignature({ action: "accept", auth, code, pkmn_uid: pkmnUid });
  if (!sigCheck.ok) return res.status(401).json({ ok: false, error: sigCheck.error });

  if (!code || !pokemonB || typeof pokemonB !== "object" || !pokemonB.species || !pkmnUid) {
    return res.status(400).json({ ok: false, error: "Dados de aceite invalidos." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const playerCheck = await authenticatePlayer(client, auth, {
      publicId: req.body?.public_id,
      trainerName: req.body?.trainer_name,
    });
    if (!playerCheck.ok) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: playerCheck.error });
    }

    const offerQ = await client.query(
      `SELECT o.*, p.trainer_name AS creator_name
       FROM trade_offers o
       JOIN trade_players p ON p.save_id = o.creator_save
       WHERE o.code = $1 FOR UPDATE`,
      [code]
    );
    if (offerQ.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Oferta nao encontrada." });
    }

    const offer = offerQ.rows[0];
    if (offer.status !== "OPEN") {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, error: "Esta oferta ja nao esta aberta." });
    }
    if (offer.creator_save === auth.save_id) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Voce nao pode aceitar sua propria oferta." });
    }

    const partnerName = String(req.body?.trainer_name || "Trainer");
    const nowSec = Math.floor(Date.now() / 1000);

    await client.query(
      `UPDATE trade_offers
       SET partner_save = $2,
           partner_name = $3,
           pokemon_b = $4::jsonb,
           status = 'MATCHED',
           updated_at = $5
       WHERE code = $1`,
      [code, auth.save_id, partnerName, JSON.stringify(pokemonB), nowSec]
    );

    const sync = await advancePlayerSeq(client, auth.save_id);
    await writeAudit(client, code, "accept", auth.save_id, { uid: pkmnUid });
    await client.query("COMMIT");

    return res.json({
      ok: true,
      pokemon_a: offer.pokemon_a,
      partner_name: offer.creator_name,
      ...sync,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[/trade/accept]", err);
    return res.status(500).json({ ok: false, error: "Erro ao concluir troca." });
  } finally {
    client.release();
  }
});

// GET /trade/mine
router.get("/mine", async (req, res) => {
  const auth = extractAuth(req);
  const sigCheck = verifySignature({ action: "mine", auth });
  if (!sigCheck.ok) return res.status(401).json({ ok: false, error: sigCheck.error });

  try {
    const q = await pool.query(
      `SELECT code, status, pokemon_a, pokemon_b, partner_name, created_at
       FROM trade_offers
       WHERE creator_save = $1 AND status IN ('OPEN', 'MATCHED')
       ORDER BY created_at DESC`,
      [auth.save_id]
    );
    return res.json({ ok: true, trades: q.rows });
  } catch (err) {
    console.error("[/trade/mine]", err);
    return res.status(500).json({ ok: false, error: "Erro ao consultar suas trocas." });
  }
});

// POST /trade/complete
router.post("/complete", async (req, res) => {
  const auth = extractAuth(req);
  const code = String(req.body?.code || "").trim().toUpperCase();
  const pkmnUid = String(req.body?.pkmn_uid || "");

  const sigCheck = verifySignature({ action: "complete", auth, code, pkmn_uid: pkmnUid });
  if (!sigCheck.ok) return res.status(401).json({ ok: false, error: sigCheck.error });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const playerCheck = await authenticatePlayer(client, auth);
    if (!playerCheck.ok) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: playerCheck.error });
    }

    const offerQ = await client.query(
      `SELECT * FROM trade_offers WHERE code = $1 FOR UPDATE`,
      [code]
    );
    if (offerQ.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Oferta nao encontrada." });
    }

    const offer = offerQ.rows[0];
    if (offer.creator_save !== auth.save_id) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: "Apenas o criador pode finalizar esta oferta." });
    }
    if (offer.status !== "MATCHED") {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, error: "Oferta ainda nao foi aceita." });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    await client.query(
      `UPDATE trade_offers SET status = 'COMPLETED', updated_at = $2 WHERE code = $1`,
      [code, nowSec]
    );

    const sync = await advancePlayerSeq(client, auth.save_id);
    await writeAudit(client, code, "complete", auth.save_id, { uid: pkmnUid });
    await client.query("COMMIT");

    return res.json({ ok: true, ...sync });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[/trade/complete]", err);
    return res.status(500).json({ ok: false, error: "Erro ao finalizar troca." });
  } finally {
    client.release();
  }
});

// POST /trade/cancel
router.post("/cancel", async (req, res) => {
  const auth = extractAuth(req);
  const code = String(req.body?.code || "").trim().toUpperCase();

  const sigCheck = verifySignature({ action: "cancel", auth, code });
  if (!sigCheck.ok) return res.status(401).json({ ok: false, error: sigCheck.error });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const playerCheck = await authenticatePlayer(client, auth);
    if (!playerCheck.ok) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: playerCheck.error });
    }

    const offerQ = await client.query(
      `SELECT * FROM trade_offers WHERE code = $1 FOR UPDATE`,
      [code]
    );
    if (offerQ.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Oferta nao encontrada." });
    }

    const offer = offerQ.rows[0];
    if (offer.creator_save !== auth.save_id) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: "Apenas o criador pode cancelar esta oferta." });
    }
    if (offer.status !== "OPEN") {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, error: "Oferta nao esta mais aberta (atualize o status)." });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    await client.query(
      `UPDATE trade_offers SET status = 'CANCELED', updated_at = $2 WHERE code = $1`,
      [code, nowSec]
    );

    const sync = await advancePlayerSeq(client, auth.save_id);
    await writeAudit(client, code, "cancel", auth.save_id, {});
    await client.query("COMMIT");

    return res.json({ ok: true, pokemon_a: offer.pokemon_a, ...sync });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[/trade/cancel]", err);
    return res.status(500).json({ ok: false, error: "Erro ao cancelar oferta." });
  } finally {
    client.release();
  }
});

module.exports = router;
