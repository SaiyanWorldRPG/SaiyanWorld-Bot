// =============================================================================
// tradeRoutes.js — Rotas /trade/* + Motor Anti-Burlagem (5 Camadas)
// =============================================================================
const crypto = require("crypto");
const express = require("express");
const tradeDb = require("./tradeDb");

const router = express.Router();

// =============================================================================
// CONFIGURAÇÕES (VIA VARIÁVEIS DE AMBIENTE NO RAILWAY)
// =============================================================================
const TRADE_MAX_ACTIVE_OFFERS  = parseInt(process.env.TRADE_MAX_ACTIVE_OFFERS  || "3", 10);
const TRADE_MIN_BADGES         = parseInt(process.env.TRADE_MIN_BADGES         || "4", 10);
const TRADE_MIN_PLAY_TIME_SECS = parseInt(process.env.TRADE_MIN_PLAY_TIME_SECS || "7200", 10);
const TRADE_DAILY_LIMIT        = parseInt(process.env.TRADE_DAILY_LIMIT        || "5", 10);
const TRADE_CREATE_COOLDOWN    = parseInt(process.env.TRADE_CREATE_COOLDOWN    || "60", 10);
const TRADE_OFFER_TTL_SECS     = parseInt(process.env.TRADE_OFFER_TTL_SECS     || String(7 * 86400), 10);
const TRADE_TS_WINDOW_SECS     = parseInt(process.env.TRADE_TS_WINDOW_SECS     || "600", 10);
const TRADE_HELD_ITEM_MODE     = String(process.env.TRADE_HELD_ITEM_MODE       || "evo_only").toLowerCase();
const TRADE_ALLOW_DIABLO       = String(process.env.TRADE_ALLOW_DIABLO         || "true").toLowerCase() !== "false";
const TRADE_BLOCK_EVENT_PKMN   = String(process.env.TRADE_BLOCK_EVENT_POKEMON  || "false").toLowerCase() === "true";
const TRADE_FUNNEL_MAX_AGE     = parseInt(process.env.TRADE_FUNNEL_MAX_AGE     || "18000", 10); // 5h
const TRADE_FUNNEL_THRESHOLD   = parseInt(process.env.TRADE_FUNNEL_THRESHOLD   || "3", 10);

const EVO_HELD_ITEMS = new Set([
  "METALCOAT", "KINGSROCK", "DRAGONSCALE", "UPGRADE", "DUBIOUSDISC",
  "PROTECTOR", "ELECTIRIZER", "MAGMARIZER", "RAZORFANG", "RAZORCLAW",
  "REAPERCLOTH", "PRISMSCALE", "SACHET", "WHIPPEDDREAM",
  "DEEPSEATOOTH", "DEEPSEASCALE"
]);

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Sem O/0/I/1

// =============================================================================
// HELPERS DE SEGURANÇA, ALERTAS E EXTRAÇÃO DE RGs
// =============================================================================
function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function generateTradeCode() {
  const bytes = crypto.randomBytes(4);
  let suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `TR-${suffix}`;
}

function generateNonce() {
  return crypto.randomBytes(12).toString("hex");
}

async function sendDiscordAlert(title, lines, color = 0xe74c3c) {
  const webhook = process.env.TRADE_DISCORD_WEBHOOK;
  if (!webhook) return;
  try {
    await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [
          {
            title,
            description: lines.join("\n"),
            color,
            timestamp: new Date().toISOString()
          }
        ]
      })
    });
  } catch (err) {
    console.error("[TradeAlert WARN]", err.message);
  }
}

function summarizePokemon(p) {
  if (!p || typeof p !== "object") return "-";
  const tier = p.tier ? ` [${String(p.tier).toUpperCase()}]` : "";
  const shiny = p.super_shiny ? " [SUPER SHINY]" : p.shiny ? " [SHINY]" : "";
  const eqCount = Array.isArray(p.diablo_equips) ? p.diablo_equips.length : 0;
  const eqTxt = eqCount > 0 ? ` [+${eqCount} Eq]` : "";
  return `${p.species} Lv.${p.level || 1}${tier}${shiny}${eqTxt}`;
}

// Camada 5: Valida assinatura SHA-256 idêntica ao Ruby 002
function verifySignature(src, action, code = "", pkmnUid = "") {
  const secret = process.env.TRADE_API_SECRET;
  if (!secret || secret === "TROQUE_ESTA_CHAVE_SECRETA_32_CHARS") {
    return { ok: false, error: "TRADE_API_SECRET nao configurado no servidor." };
  }

  const saveId   = String(src.save_id || "").trim();
  const token    = String(src.token || "").trim();
  const seq      = parseInt(src.seq, 10);
  const nonce    = String(src.nonce ?? "");
  const ts       = parseInt(src.ts, 10);
  const sig      = String(src.sig || "").trim().toLowerCase();
  const badges   = parseInt(src.badges || "0", 10) || 0;
  const playTime = parseInt(src.play_time || "0", 10) || 0;

  if (!saveId || !saveId.startsWith("SV_") || token.length < 16 || isNaN(seq) || seq < 0 || isNaN(ts) || sig.length !== 64) {
    return { ok: false, error: "Credenciais de troca invalidas." };
  }

  if (Math.abs(nowSec() - ts) > TRADE_TS_WINDOW_SECS) {
    return { ok: false, error: "Relogio do dispositivo dessincronizado. Ajuste a data/hora e tente novamente." };
  }

  const cd = String(code || "").trim().toUpperCase();
  const puk = String(pkmnUid || "");
  const canonical = `${action}|${saveId}|${token}|${seq}|${nonce}|${cd}|${puk}|${ts}|${secret}`;
  const expected = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");

  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, error: "Assinatura de seguranca invalida." };
  }

  return {
    ok: true,
    auth: { saveId, token, seq, nonce, ts, badges, playTime }
  };
}

// Camadas 2, 3 e 4: Valida payload do Pokémon, itens segurados e extrai todos os UIDs
function validatePokemonPayload(pkmn) {
  if (!pkmn || typeof pkmn !== "object") {
    return { ok: false, error: "Dados do Lutador ausentes." };
  }
  const uid = String(pkmn.uid || "").trim();
  if (!uid.startsWith("PK:") || !pkmn.species) {
    return { ok: false, error: "Lutador sem identificacao valida." };
  }

  if (TRADE_BLOCK_EVENT_PKMN && Number(pkmn.obtain_method) === 4) {
    return { ok: false, error: "Lutadores de Evento/Promocao nao podem ser trocados." };
  }

  // Camada 3: Política de item segurado
  if (pkmn.item) {
    const itemUp = String(pkmn.item).trim().toUpperCase();
    if (TRADE_HELD_ITEM_MODE === "none") {
      return { ok: false, error: "Itens segurados nao sao permitidos nas trocas online." };
    }
    if (TRADE_HELD_ITEM_MODE === "evo_only" && !EVO_HELD_ITEMS.has(itemUp)) {
      return { ok: false, error: `Item '${itemUp}' nao permitido (apenas itens de evolucao).` };
    }
  }

  const uids = [{ uid, kind: "POKEMON" }];

  if (Array.isArray(pkmn.diablo_equips) && pkmn.diablo_equips.length > 0) {
    if (!TRADE_ALLOW_DIABLO) {
      return { ok: false, error: "Equipamentos Diablo nao sao permitidos nas trocas." };
    }
    const seen = new Set();
    for (const eq of pkmn.diablo_equips) {
      if (!eq || typeof eq !== "object") continue;
      const eqUid = String(eq.uid || "").trim();
      if (!eqUid) {
        return { ok: false, error: "Equipamento Diablo sem RG unico. Atualize o jogo." };
      }
      if (seen.has(eqUid)) {
        return { ok: false, error: "Equipamento Diablo duplicado detectado no mesmo Lutador!" };
      }
      seen.add(eqUid);
      uids.push({ uid: eqUid, kind: "DIABLO" });
    }
  }

  return { ok: true, uids };
}

function checkProgression(auth) {
  if (TRADE_MIN_BADGES > 0 && auth.badges < TRADE_MIN_BADGES) {
    return `Voce precisa de pelo menos ${TRADE_MIN_BADGES} Medalha(s) para trocar online.`;
  }
  if (TRADE_MIN_PLAY_TIME_SECS > 0 && auth.playTime < TRADE_MIN_PLAY_TIME_SECS) {
    const hrs = Math.ceil(TRADE_MIN_PLAY_TIME_SECS / 3600);
    return `Tempo minimo de jogo para trocas online: ${hrs}h.`;
  }
  return null;
}

// Camada 1: Valida e avança save_id + seq + nonce (bloqueia rollback de backup)
async function lockAndAdvanceSave(client, auth, publicId, trainerName, actionLabel) {
  const now = nowSec();
  const res = await client.query("SELECT * FROM trade_saves WHERE save_id = $1 FOR UPDATE", [auth.saveId]);

  if (res.rows.length === 0) {
    // Primeiro uso deste save_id no servidor
    if (auth.seq !== 0 || auth.nonce !== "") {
      return {
        ok: false,
        error: "Estado de save inconsistente. Contate a staff no Discord."
      };
    }
    const nextSeq = 1;
    const nextNonce = generateNonce();
    await client.query(
      `INSERT INTO trade_saves
         (save_id, token, public_id, trainer_name, seq, nonce, last_play_time, last_badges, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [auth.saveId, auth.token, publicId, trainerName, nextSeq, nextNonce, auth.playTime, auth.badges, now]
    );
    return { ok: true, nextSeq, nextNonce, saveRow: { last_create_at: 0 } };
  }

  const row = res.rows[0];
  if (row.locked) {
    return {
      ok: false,
      error: "Save bloqueado pelo sistema anti-fraude (rollback detectado). Solicite revisao no Discord."
    };
  }

  const mismatch =
    row.token !== auth.token ||
    Number(row.seq) !== auth.seq ||
    String(row.nonce) !== auth.nonce;

  if (mismatch && !row.resync_allowed) {
    const reason = `Rollback/dessincronia em ${actionLabel}: esperado seq=${row.seq}, recebido seq=${auth.seq} (tokenMatch=${row.token === auth.token})`;
    await client.query(
      `UPDATE trade_saves SET locked = TRUE, lock_reason = $2, updated_at = $3 WHERE save_id = $1`,
      [auth.saveId, reason, now]
    );
    await client.query(
      `INSERT INTO trade_logs (event_type, actor_save_id, summary) VALUES ('ALERT', $1, $2)`,
      [auth.saveId, reason]
    );
    // Dispara alerta fora do fluxo crítico (commit acontecerá ao encerrar)
    return {
      ok: false,
      persistLock: true,
      alertTitle: "🚨 ALERTA ANTI-BURLAGEM: Rollback de Save Detectado",
      alertLines: [
        `**Jogador:** ${trainerName} (Public ID \`${publicId}\`)`,
        `**Save ID:** \`${auth.saveId}\``,
        `**Acao:** \`${actionLabel}\``,
        `**Esperado:** seq \`${row.seq}\` | **Recebido:** seq \`${auth.seq}\``,
        `**Token bateu:** \`${row.token === auth.token}\``,
        `Save travado automaticamente. Use \`!unlocktrade ${auth.saveId}\` somente apos verificar.`
      ],
      error: "Rollback de backup detectado! Trocas bloqueadas neste save."
    };
  }

  const nextSeq = Math.max(Number(row.seq), auth.seq) + 1;
  const nextNonce = generateNonce();
  await client.query(
    `UPDATE trade_saves
     SET token = $2, public_id = $3, trainer_name = $4,
         seq = $5, nonce = $6, resync_allowed = FALSE,
         last_play_time = GREATEST(last_play_time, $7),
         last_badges = GREATEST(last_badges, $8),
         updated_at = $9
     WHERE save_id = $1`,
    [auth.saveId, auth.token, publicId, trainerName, nextSeq, nextNonce, auth.playTime, auth.badges, now]
  );

  return { ok: true, nextSeq, nextNonce, saveRow: row };
}

// Camada 2: Valida custódia global de Pokémon e Diablo Equips
async function verifyCustodyOwnership(client, saveId, uids) {
  for (const item of uids) {
    const res = await client.query("SELECT * FROM trade_custody WHERE uid = $1 FOR UPDATE", [item.uid]);
    if (res.rows.length > 0) {
      const c = res.rows[0];
      if (c.owner_save_id !== saveId || c.status === "IN_ESCROW") {
        return {
          ok: false,
          conflictUid: item.uid,
          conflictKind: item.kind,
          actualOwner: c.owner_save_id,
          actualStatus: c.status
        };
      }
    }
  }
  return { ok: true };
}

async function setCustodyBatch(client, uids, ownerSaveId, status, offerCode) {
  const now = nowSec();
  for (const item of uids) {
    await client.query(
      `INSERT INTO trade_custody (uid, kind, owner_save_id, status, offer_code, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (uid) DO UPDATE
       SET owner_save_id = EXCLUDED.owner_save_id,
           status        = EXCLUDED.status,
           offer_code    = EXCLUDED.offer_code,
           updated_at    = EXCLUDED.updated_at`,
      [item.uid, item.kind, ownerSaveId, status, offerCode, now]
    );
  }
}

async function checkDailyLimit(client, saveId) {
  if (TRADE_DAILY_LIMIT <= 0) return true;
  const since = nowSec() - 86400;
  const res = await client.query(
    `SELECT COUNT(*)::INT AS cnt
     FROM trade_logs
     WHERE actor_save_id = $1
       AND event_type IN ('ACCEPT', 'COMPLETE')
       AND created_at >= $2`,
    [saveId, since]
  );
  return res.rows[0].cnt < TRADE_DAILY_LIMIT;
}

async function checkFunnelAlert(client, receiverSaveId, receiverName, receiverPublicId) {
  const since = nowSec() - 86400;
  const res = await client.query(
    `SELECT COUNT(DISTINCT partner_save_id)::INT AS low_age_sources
     FROM trade_logs
     WHERE actor_save_id = $1
       AND event_type IN ('ACCEPT', 'COMPLETE')
       AND created_at >= $2
       AND partner_save_id IS NOT NULL
       AND partner_play_time < $3`,
    [receiverSaveId, since, TRADE_FUNNEL_MAX_AGE]
  );
  const count = res.rows[0].low_age_sources;
  if (count >= TRADE_FUNNEL_THRESHOLD) {
    return {
      title: "⚠️ ALERTA ANTI-FARM: Possivel Funil de Saves Novos",
      lines: [
        `**Destinatario:** ${receiverName} (Public ID \`${receiverPublicId}\`)`,
        `**Save ID:** \`${receiverSaveId}\``,
        `**Origem:** recebeu trocas de **${count} saves diferentes** com menos de ${Math.round(TRADE_FUNNEL_MAX_AGE / 3600)}h nas ultimas 24h.`,
        `Use \`!tradelog ${receiverSaveId}\` para auditar.`
      ]
    };
  }
  return null;
}

// Middleware comum para checar disponibilidade do PostgreSQL
router.use((_req, res, next) => {
  if (!tradeDb.isReady()) {
    return res.status(503).json({
      ok: false,
      error: "Sistema de trocas temporariamente indisponivel (PostgreSQL offline)."
    });
  }
  next();
});

// =============================================================================
// 1. POST /trade/create — Deposita Pokémon e gera código TR-XXXX
// =============================================================================
router.post("/create", async (req, res) => {
  const body = req.body || {};
  const pkmn = body.pokemon;
  const pkmnUid = pkmn && pkmn.uid ? String(pkmn.uid) : "";

  const vSig = verifySignature(body, "create", "", pkmnUid);
  if (!vSig.ok) return res.status(401).json({ ok: false, error: vSig.error });

  const progErr = checkProgression(vSig.auth);
  if (progErr) return res.status(403).json({ ok: false, error: progErr });

  const vPkmn = validatePokemonPayload(pkmn);
  if (!vPkmn.ok) return res.status(400).json({ ok: false, error: vPkmn.error });

  const publicId = String(body.public_id || "00000").replace(/\D/g, "").padStart(5, "0").slice(-5);
  const trainerName = String(body.trainer_name || "Trainer").trim().slice(0, 24) || "Trainer";

  try {
    let pendingAlert = null;
    const outcome = await tradeDb.withTransaction(async (client) => {
      const saveState = await lockAndAdvanceSave(client, vSig.auth, publicId, trainerName, "create");
      if (!saveState.ok) {
        if (saveState.alertTitle) {
          pendingAlert = { title: saveState.alertTitle, lines: saveState.alertLines };
        }
        return { status: 403, json: { ok: false, error: saveState.error } };
      }

      // Cooldown anti-spam
      const now = nowSec();
      const lastCreate = Number(saveState.saveRow.last_create_at || 0);
      if (TRADE_CREATE_COOLDOWN > 0 && now - lastCreate < TRADE_CREATE_COOLDOWN) {
        const wait = TRADE_CREATE_COOLDOWN - (now - lastCreate);
        // Reverte avanço via throw controlado (sem travar save)
        throw Object.assign(new Error(`Aguarde ${wait}s antes de criar outra oferta.`), { httpStatus: 429 });
      }

      // Limite de ofertas OPEN por save
      const openRes = await client.query(
        "SELECT COUNT(*)::INT AS cnt FROM trade_offers WHERE creator_save_id = $1 AND status = 'OPEN'",
        [vSig.auth.saveId]
      );
      if (openRes.rows[0].cnt >= TRADE_MAX_ACTIVE_OFFERS) {
        throw Object.assign(
          new Error(`Limite de ${TRADE_MAX_ACTIVE_OFFERS} ofertas abertas atingido.`),
          { httpStatus: 400 }
        );
      }

      // Camada 2: Custódia global
      const custody = await verifyCustodyOwnership(client, vSig.auth.saveId, vPkmn.uids);
      if (!custody.ok) {
        pendingAlert = {
          title: "🚨 ALERTA ANTI-CLONE: Tentativa de Envio Duplicado",
          lines: [
            `**Jogador:** ${trainerName} (Public ID \`${publicId}\`)`,
            `**Save ID:** \`${vSig.auth.saveId}\``,
            `**Item/Lutador (${custody.conflictKind}):** \`${custody.conflictUid}\``,
            `**Dono registrado:** \`${custody.actualOwner}\` (${custody.actualStatus})`
          ]
        };
        await client.query(
          `INSERT INTO trade_logs (event_type, actor_save_id, summary) VALUES ('ALERT', $1, $2)`,
          [vSig.auth.saveId, `Clone bloqueado em create: ${custody.conflictUid}`]
        );
        return {
          status: 403,
          json: { ok: false, error: "Lutador ou equipamento ja registrado em outro save/troca (bloqueio anti-clone)." }
        };
      }

      // Gera código único
      let code = null;
      for (let i = 0; i < 8; i++) {
        const cand = generateTradeCode();
        const exists = await client.query("SELECT 1 FROM trade_offers WHERE code = $1", [cand]);
        if (exists.rows.length === 0) {
          code = cand;
          break;
        }
      }
      if (!code) throw Object.assign(new Error("Falha ao gerar codigo de troca."), { httpStatus: 500 });

      await client.query(
        `INSERT INTO trade_offers
           (code, status, creator_save_id, creator_public_id, creator_name, creator_play_time, pokemon_a, created_at, expires_at)
         VALUES ($1, 'OPEN', $2, $3, $4, $5, $6, $7, $8)`,
        [code, vSig.auth.saveId, publicId, trainerName, vSig.auth.playTime, JSON.stringify(pkmn), now, now + TRADE_OFFER_TTL_SECS]
      );

      await client.query("UPDATE trade_saves SET last_create_at = $2 WHERE save_id = $1", [vSig.auth.saveId, now]);
      await setCustodyBatch(client, vPkmn.uids, vSig.auth.saveId, "IN_ESCROW", code);

      await client.query(
        `INSERT INTO trade_logs (event_type, code, actor_save_id, summary) VALUES ('CREATE', $1, $2, $3)`,
        [code, vSig.auth.saveId, summarizePokemon(pkmn)]
      );

      return {
        status: 200,
        json: {
          ok: true,
          code,
          next_seq: saveState.nextSeq,
          next_nonce: saveState.nextNonce
        }
      };
    });

    if (pendingAlert) await sendDiscordAlert(pendingAlert.title, pendingAlert.lines);
    return res.status(outcome.status).json(outcome.json);
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ ok: false, error: err.message });
    console.error("[/trade/create ERR]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao criar oferta." });
  }
});

// =============================================================================
// 2. GET /trade/lookup — Consulta oferta OPEN pelo código
// =============================================================================
router.get("/lookup", async (req, res) => {
  const q = req.query || {};
  const code = String(q.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ ok: false, error: "Codigo ausente." });

  const vSig = verifySignature(q, "lookup", code, "");
  if (!vSig.ok) return res.status(401).json({ ok: false, error: vSig.error });

  try {
    const p = tradeDb.getPool();
    const saveCheck = await p.query("SELECT locked FROM trade_saves WHERE save_id = $1", [vSig.auth.saveId]);
    if (saveCheck.rows[0]?.locked) {
      return res.status(403).json({ ok: false, error: "Save bloqueado pelo sistema anti-fraude." });
    }

    const offerRes = await p.query("SELECT * FROM trade_offers WHERE code = $1", [code]);
    if (offerRes.rows.length === 0) {
      return res.json({ ok: false, error: `Codigo '${code}' nao encontrado.` });
    }

    const offer = offerRes.rows[0];
    if (offer.status === "OPEN" && Number(offer.expires_at) < nowSec()) {
      return res.json({ ok: false, error: `A oferta '${code}' expirou.` });
    }

    return res.json({
      ok: true,
      offer: {
        status: offer.status,
        is_own_offer: offer.creator_save_id === vSig.auth.saveId,
        trainer_name: offer.creator_name,
        public_id: offer.creator_public_id,
        pokemon: offer.pokemon_a,
        created_at: Number(offer.created_at)
      }
    });
  } catch (err) {
    console.error("[/trade/lookup ERR]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao consultar oferta." });
  }
});

// =============================================================================
// 3. POST /trade/accept — Jogador B aceita oferta e recebe pokemon_a
// =============================================================================
router.post("/accept", async (req, res) => {
  const body = req.body || {};
  const code = String(body.code || "").trim().toUpperCase();
  const pkmnB = body.pokemon;
  const pkmnUid = pkmnB && pkmnB.uid ? String(pkmnB.uid) : "";

  if (!code) return res.status(400).json({ ok: false, error: "Codigo ausente." });

  const vSig = verifySignature(body, "accept", code, pkmnUid);
  if (!vSig.ok) return res.status(401).json({ ok: false, error: vSig.error });

  const progErr = checkProgression(vSig.auth);
  if (progErr) return res.status(403).json({ ok: false, error: progErr });

  const vPkmn = validatePokemonPayload(pkmnB);
  if (!vPkmn.ok) return res.status(400).json({ ok: false, error: vPkmn.error });

  const publicId = String(body.public_id || "00000").replace(/\D/g, "").padStart(5, "0").slice(-5);
  const trainerName = String(body.trainer_name || "Trainer").trim().slice(0, 24) || "Trainer";

  try {
    let pendingAlert = null;
    let funnelAlert = null;

    const outcome = await tradeDb.withTransaction(async (client) => {
      const saveState = await lockAndAdvanceSave(client, vSig.auth, publicId, trainerName, "accept");
      if (!saveState.ok) {
        if (saveState.alertTitle) {
          pendingAlert = { title: saveState.alertTitle, lines: saveState.alertLines };
        }
        return { status: 403, json: { ok: false, error: saveState.error } };
      }

      const withinLimit = await checkDailyLimit(client, vSig.auth.saveId);
      if (!withinLimit) {
        throw Object.assign(
          new Error(`Limite diario de ${TRADE_DAILY_LIMIT} trocas atingido. Tente novamente amanha.`),
          { httpStatus: 429 }
        );
      }

      // Trava a oferta atomicamente
      const offerRes = await client.query("SELECT * FROM trade_offers WHERE code = $1 FOR UPDATE", [code]);
      if (offerRes.rows.length === 0) {
        throw Object.assign(new Error(`Oferta '${code}' nao encontrada.`), { httpStatus: 404 });
      }

      const offer = offerRes.rows[0];
      if (offer.status !== "OPEN") {
        throw Object.assign(new Error("Esta oferta ja foi aceita ou cancelada."), { httpStatus: 409 });
      }
      if (Number(offer.expires_at) < nowSec()) {
        throw Object.assign(new Error("Esta oferta expirou."), { httpStatus: 410 });
      }
      if (offer.creator_save_id === vSig.auth.saveId) {
        throw Object.assign(new Error("Voce nao pode trocar com o mesmo save!"), { httpStatus: 403 });
      }

      // Camada 2: Custódia do Pokémon/Diablo enviado por B
      const custodyB = await verifyCustodyOwnership(client, vSig.auth.saveId, vPkmn.uids);
      if (!custodyB.ok) {
        pendingAlert = {
          title: "🚨 ALERTA ANTI-CLONE: Tentativa de Aceite com Clone",
          lines: [
            `**Jogador:** ${trainerName} (Public ID \`${publicId}\`)`,
            `**Save ID:** \`${vSig.auth.saveId}\``,
            `**Oferta:** \`${code}\``,
            `**UID (${custodyB.conflictKind}):** \`${custodyB.conflictUid}\``,
            `**Dono registrado:** \`${custodyB.actualOwner}\` (${custodyB.actualStatus})`
          ]
        };
        await client.query(
          `INSERT INTO trade_logs (event_type, code, actor_save_id, summary) VALUES ('ALERT', $1, $2, $3)`,
          [code, vSig.auth.saveId, `Clone bloqueado em accept: ${custodyB.conflictUid}`]
        );
        return {
          status: 403,
          json: { ok: false, error: "Lutador ou equipamento ja pertence a outro save (bloqueio anti-clone)." }
        };
      }

      const now = nowSec();
      await client.query(
        `UPDATE trade_offers
         SET status = 'MATCHED',
             partner_save_id = $2,
             partner_public_id = $3,
             partner_name = $4,
             partner_play_time = $5,
             pokemon_b = $6,
             matched_at = $7
         WHERE code = $1`,
        [code, vSig.auth.saveId, publicId, trainerName, vSig.auth.playTime, JSON.stringify(pkmnB), now]
      );

      // Transfere custódia dos itens de A para B (agora são OWNED por B)
      await client.query(
        `UPDATE trade_custody
         SET owner_save_id = $2, status = 'OWNED', offer_code = NULL, updated_at = $3
         WHERE offer_code = $1`,
        [code, vSig.auth.saveId, now]
      );

      // Coloca itens de B em escrow destinados ao criador A
      await setCustodyBatch(client, vPkmn.uids, offer.creator_save_id, "IN_ESCROW", code);

      await client.query(
        `INSERT INTO trade_logs (event_type, code, actor_save_id, partner_save_id, partner_play_time, summary)
         VALUES ('ACCEPT', $1, $2, $3, $4, $5)`,
        [
          code,
          vSig.auth.saveId,
          offer.creator_save_id,
          Number(offer.creator_play_time || 0),
          `Enviou ${summarizePokemon(pkmnB)} | Recebeu ${summarizePokemon(offer.pokemon_a)}`
        ]
      );

      funnelAlert = await checkFunnelAlert(client, vSig.auth.saveId, trainerName, publicId);

      return {
        status: 200,
        json: {
          ok: true,
          pokemon_a: offer.pokemon_a,
          partner_name: offer.creator_name,
          next_seq: saveState.nextSeq,
          next_nonce: saveState.nextNonce
        }
      };
    });

    if (pendingAlert) await sendDiscordAlert(pendingAlert.title, pendingAlert.lines);
    if (funnelAlert) await sendDiscordAlert(funnelAlert.title, funnelAlert.lines, 0xf39c12);
    return res.status(outcome.status).json(outcome.json);
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ ok: false, error: err.message });
    console.error("[/trade/accept ERR]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao aceitar oferta." });
  }
});

// =============================================================================
// 4. GET /trade/mine — Lista ofertas OPEN e MATCHED do save
// =============================================================================
router.get("/mine", async (req, res) => {
  const q = req.query || {};
  const vSig = verifySignature(q, "mine", "", "");
  if (!vSig.ok) return res.status(401).json({ ok: false, error: vSig.error });

  try {
    const p = tradeDb.getPool();
    const saveCheck = await p.query("SELECT locked FROM trade_saves WHERE save_id = $1", [vSig.auth.saveId]);
    if (saveCheck.rows[0]?.locked) {
      return res.status(403).json({ ok: false, error: "Save bloqueado pelo sistema anti-fraude." });
    }

    const offersRes = await p.query(
      `SELECT code, status, pokemon_a, pokemon_b, partner_name, created_at
       FROM trade_offers
       WHERE creator_save_id = $1 AND status IN ('OPEN', 'MATCHED')
       ORDER BY created_at DESC`,
      [vSig.auth.saveId]
    );

    const trades = offersRes.rows.map((r) => ({
      code: r.code,
      status: r.status,
      pokemon_a: r.pokemon_a,
      pokemon_b: r.pokemon_b,
      partner_name: r.partner_name || "Trainer",
      created_at: Number(r.created_at)
    }));

    return res.json({ ok: true, trades });
  } catch (err) {
    console.error("[/trade/mine ERR]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao sincronizar trocas." });
  }
});

// =============================================================================
// 5. POST /trade/complete — Jogador A resgata pokemon_b de uma troca MATCHED
// =============================================================================
router.post("/complete", async (req, res) => {
  const body = req.body || {};
  const code = String(body.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ ok: false, error: "Codigo ausente." });

  try {
    const p = tradeDb.getPool();
    // Busca UID do pokemon_b para conferir a assinatura do cliente
    const pre = await p.query("SELECT pokemon_b FROM trade_offers WHERE code = $1", [code]);
    const pkmnBUid = pre.rows[0]?.pokemon_b?.uid ? String(pre.rows[0].pokemon_b.uid) : "";

    const vSig = verifySignature(body, "complete", code, pkmnBUid);
    if (!vSig.ok) return res.status(401).json({ ok: false, error: vSig.error });

    let pendingAlert = null;
    let funnelAlert = null;

    const outcome = await tradeDb.withTransaction(async (client) => {
      const offerRes = await client.query("SELECT * FROM trade_offers WHERE code = $1 FOR UPDATE", [code]);
      if (offerRes.rows.length === 0) {
        throw Object.assign(new Error(`Oferta '${code}' nao encontrada.`), { httpStatus: 404 });
      }
      const offer = offerRes.rows[0];
      if (offer.creator_save_id !== vSig.auth.saveId) {
        throw Object.assign(new Error("Esta oferta nao pertence a este save."), { httpStatus: 403 });
      }
      if (offer.status !== "MATCHED") {
        throw Object.assign(new Error("Esta oferta ainda nao foi aceita ou ja foi resgatada."), { httpStatus: 409 });
      }

      const saveState = await lockAndAdvanceSave(
        client,
        vSig.auth,
        offer.creator_public_id,
        offer.creator_name,
        "complete"
      );
      if (!saveState.ok) {
        if (saveState.alertTitle) {
          pendingAlert = { title: saveState.alertTitle, lines: saveState.alertLines };
        }
        return { status: 403, json: { ok: false, error: saveState.error } };
      }

      const now = nowSec();
      await client.query(
        "UPDATE trade_offers SET status = 'COMPLETED', completed_at = $2 WHERE code = $1",
        [code, now]
      );

      // Libera custódia do pokemon_b (e Diablo equips) para OWNED pelo criador A
      await client.query(
        `UPDATE trade_custody
         SET status = 'OWNED', owner_save_id = $2, offer_code = NULL, updated_at = $3
         WHERE offer_code = $1`,
        [code, vSig.auth.saveId, now]
      );

      await client.query(
        `INSERT INTO trade_logs (event_type, code, actor_save_id, partner_save_id, partner_play_time, summary)
         VALUES ('COMPLETE', $1, $2, $3, $4, $5)`,
        [
          code,
          vSig.auth.saveId,
          offer.partner_save_id,
          Number(offer.partner_play_time || 0),
          `Enviou ${summarizePokemon(offer.pokemon_a)} | Recebeu ${summarizePokemon(offer.pokemon_b)}`
        ]
      );

      funnelAlert = await checkFunnelAlert(client, vSig.auth.saveId, offer.creator_name, offer.creator_public_id);

      return {
        status: 200,
        json: {
          ok: true,
          next_seq: saveState.nextSeq,
          next_nonce: saveState.nextNonce
        }
      };
    });

    if (pendingAlert) await sendDiscordAlert(pendingAlert.title, pendingAlert.lines);
    if (funnelAlert) await sendDiscordAlert(funnelAlert.title, funnelAlert.lines, 0xf39c12);
    return res.status(outcome.status).json(outcome.json);
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ ok: false, error: err.message });
    console.error("[/trade/complete ERR]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao resgatar troca." });
  }
});

// =============================================================================
// 6. POST /trade/cancel — Cancela oferta OPEN e devolve pokemon_a
// =============================================================================
router.post("/cancel", async (req, res) => {
  const body = req.body || {};
  const code = String(body.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ ok: false, error: "Codigo ausente." });

  const vSig = verifySignature(body, "cancel", code, "");
  if (!vSig.ok) return res.status(401).json({ ok: false, error: vSig.error });

  try {
    let pendingAlert = null;

    const outcome = await tradeDb.withTransaction(async (client) => {
      const offerRes = await client.query("SELECT * FROM trade_offers WHERE code = $1 FOR UPDATE", [code]);
      if (offerRes.rows.length === 0) {
        throw Object.assign(new Error(`Oferta '${code}' nao encontrada.`), { httpStatus: 404 });
      }
      const offer = offerRes.rows[0];
      if (offer.creator_save_id !== vSig.auth.saveId) {
        throw Object.assign(new Error("Esta oferta nao pertence a este save."), { httpStatus: 403 });
      }
      if (offer.status !== "OPEN") {
        throw Object.assign(
          new Error("Nao e possivel cancelar: oferta ja foi aceita ou encerrada. Atualize o status!"),
          { httpStatus: 409 }
        );
      }

      const saveState = await lockAndAdvanceSave(
        client,
        vSig.auth,
        offer.creator_public_id,
        offer.creator_name,
        "cancel"
      );
      if (!saveState.ok) {
        if (saveState.alertTitle) {
          pendingAlert = { title: saveState.alertTitle, lines: saveState.alertLines };
        }
        return { status: 403, json: { ok: false, error: saveState.error } };
      }

      const now = nowSec();
      await client.query("UPDATE trade_offers SET status = 'CANCELED' WHERE code = $1", [code]);

      // Devolve custódia dos itens em escrow para o criador A
      await client.query(
        `UPDATE trade_custody
         SET status = 'OWNED', owner_save_id = $2, offer_code = NULL, updated_at = $3
         WHERE offer_code = $1`,
        [code, vSig.auth.saveId, now]
      );

      await client.query(
        `INSERT INTO trade_logs (event_type, code, actor_save_id, summary) VALUES ('CANCEL', $1, $2, $3)`,
        [code, vSig.auth.saveId, `Cancelada pelo criador (${summarizePokemon(offer.pokemon_a)})`]
      );

      return {
        status: 200,
        json: {
          ok: true,
          pokemon_a: offer.pokemon_a,
          next_seq: saveState.nextSeq,
          next_nonce: saveState.nextNonce
        }
      };
    });

    if (pendingAlert) await sendDiscordAlert(pendingAlert.title, pendingAlert.lines);
    return res.status(outcome.status).json(outcome.json);
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ ok: false, error: err.message });
    console.error("[/trade/cancel ERR]", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao cancelar oferta." });
  }
});

module.exports = router;
