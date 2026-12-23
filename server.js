// =============================================================================
// server.js — BOT DO DISCORD + SERVIDOR WEB INTEGRADO (RAILWAY + GITHUB)
// Recompensas Remotas (001) + Trocas Diretas Anti-Burlagem (002)
// =============================================================================
const { Octokit } = require("@octokit/rest");
const { Client, GatewayIntentBits, PermissionFlagsBits } = require("discord.js");
const express = require("express");
const tradeDb = require("./tradeDb");
const tradeRoutes = require("./tradeRoutes");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

// Normaliza fallback { payload: "{...}" } caso o HTTPLite use POST form-urlencoded
app.use((req, _res, next) => {
  if (req.body && typeof req.body.payload === "string") {
    try {
      req.body = JSON.parse(req.body.payload);
    } catch (_) {}
  }
  next();
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const octokit = new Octokit({
  auth: process.env.GITHUB_TOKEN
});

const owner = process.env.GITHUB_USER;
const repo = process.env.GITHUB_REPO;
const filePath = "docs/rewards.json";

const ADMIN_ID_SET = new Set(
  String(process.env.ADMIN_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

function isStaffMember(msg) {
  if (ADMIN_ID_SET.has(msg.author.id)) return true;
  if (!msg.member) return false;
  return (
    msg.member.permissions.has(PermissionFlagsBits.Administrator) ||
    msg.member.permissions.has(PermissionFlagsBits.ManageGuild)
  );
}

// =============================================================================
// TABELAS DE VALIDAÇÃO E NORMALIZAÇÃO (PT-BR / EN-US / SEM ACENTO)
// =============================================================================
function normalizeText(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function parsePlayerId(raw) {
  const clean = String(raw || "").trim();
  if (!/^\d{1,5}$/.test(clean)) return null;
  return clean.padStart(5, "0");
}

const POKEMON_TIERS = {
  comum: "comum",         common: "comum",
  incomum: "incomum",     uncommon: "incomum",
  raro: "raro",           rare: "raro",
  epico: "epico",         epic: "epico",
  lendario: "lendario",   legendary: "lendario",
  mitico: "mitico",       mythic: "mitico",
  cosmico: "cosmico",     cosmic: "cosmico",
  ascendido: "ascendido", ascended: "ascendido"
};

const DIABLO_TIER_ROMAN = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8
};

function parseDiabloTier(raw) {
  if (!raw) return null;
  const clean = normalizeText(raw).replace(/^tier[-_]?/, "");
  if (DIABLO_TIER_ROMAN[clean]) return DIABLO_TIER_ROMAN[clean];
  const num = parseInt(clean, 10);
  if (!isNaN(num) && num >= 1 && num <= 8) return num;
  return null;
}

const DIABLO_RARITIES = {
  comum: "common",         common: "common",
  incomum: "uncommon",     uncommon: "uncommon",
  raro: "rare",            rare: "rare",
  epico: "epic",           epic: "epic",
  lendario: "legendary",   legendary: "legendary",
  mitico: "mythic",        mythic: "mythic",
  celestial: "celestial",
  cosmico: "cosmic",       cosmic: "cosmic"
};

const DIABLO_THEMES = {
  combate: "combat",     combat: "combat",
  elemental: "elemental",
  saiyan: "saiyan",      saiyajin: "saiyan",
  sinergia: "synergy",   sinergias: "synergy", synergy: "synergy"
};

function parseOptionalEquipArgs(extraArgs) {
  let rarity = null;
  let aura = 0;
  let auraSet = false;
  let theme = null;
  let mastery = null;

  for (const rawArg of extraArgs) {
    const clean = normalizeText(rawArg);
    if (!clean || clean === "-" || clean === "padrao" || clean === "default") continue;

    if (DIABLO_RARITIES[clean]) {
      rarity = DIABLO_RARITIES[clean];
      continue;
    }

    if (DIABLO_THEMES[clean]) {
      theme = DIABLO_THEMES[clean];
      continue;
    }

    if (clean === "max" || clean === "maximo" || clean === "mmax") {
      mastery = "max";
      continue;
    }

    const masteryMatch = clean.match(/^(?:m|nv|lv|lvl|maestria|mastery)[:=]?(\d+)$/);
    if (masteryMatch) {
      const mLvl = parseInt(masteryMatch[1], 10);
      if (mLvl < 1 || mLvl > 50) {
        return { error: `Nivel de Maestria invalido: \`${rawArg}\`. Use entre \`1\` e \`50\` ou \`max\`.` };
      }
      mastery = mLvl;
      continue;
    }

    const auraMatch = clean.match(/^(?:aura|a)[:=]?(\d+)$/);
    if (auraMatch) {
      const aLvl = parseInt(auraMatch[1], 10);
      if (aLvl < 0 || aLvl > 3) {
        return { error: `Nivel de Aura invalido: \`${rawArg}\`. Use de \`0\` a \`3\`.` };
      }
      aura = aLvl;
      auraSet = true;
      continue;
    }

    if (/^\d+$/.test(clean)) {
      const num = parseInt(clean, 10);
      if (!auraSet && num >= 0 && num <= 3) {
        aura = num;
        auraSet = true;
        continue;
      }
      if (num >= 1 && num <= 50) {
        mastery = num;
        continue;
      }
      return { error: `Valor numerico fora do limite: \`${rawArg}\` (Aura: 0-3 | Maestria: 1-50).` };
    }

    return { error: `Parametro opcional invalido: \`${rawArg}\`.` };
  }

  return { rarity, aura, theme, mastery };
}

function formatEquipExtras(tier, opt) {
  return [
    `Tier ${tier}`,
    opt.rarity ? `Raridade: ${opt.rarity}` : null,
    opt.aura > 0 ? `Aura Nv.${opt.aura}` : null,
    opt.mastery ? `Maestria: ${opt.mastery === "max" ? "MAX" : `Nv.${opt.mastery}`}` : null,
    opt.theme ? `Tema: ${opt.theme}` : null
  ].filter(Boolean).join(" | ");
}

// =============================================================================
// FUNÇÕES AUXILIARES GITHUB (COM FILA ANTI-409 E PROTEÇÃO CONTRA SOBRESCRITA)
// =============================================================================
let githubQueue = Promise.resolve();

function withGithubLock(task) {
  const run = githubQueue.then(task, task);
  githubQueue = run.catch(() => {});
  return run;
}

async function getRewardsJSON() {
  try {
    const res = await octokit.repos.getContent({
      owner,
      repo,
      path: filePath
    });
    const content = Buffer.from(res.data.content, "base64").toString("utf8");
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Formato inesperado em rewards.json");
    }
    return { json: parsed, sha: res.data.sha };
  } catch (err) {
    if (err.status === 404) {
      return { json: {}, sha: undefined };
    }
    console.error("[GitHub] Erro ao baixar rewards.json (operacao abortada):", err.message);
    return null;
  }
}

async function saveRewardsJSON(newJSON, sha) {
  try {
    const contentEncoded = Buffer.from(JSON.stringify(newJSON, null, 2)).toString("base64");
    const params = {
      owner,
      repo,
      path: filePath,
      message: "Atualizar recompensas via Servidor/Bot",
      content: contentEncoded
    };
    if (sha) params.sha = sha;
    await octokit.repos.createOrUpdateFileContents(params);
    return true;
  } catch (err) {
    console.error("[GitHub] Erro ao salvar rewards.json:", err.message);
    return false;
  }
}

async function pushReward(playerId, rewardObj) {
  return withGithubLock(async () => {
    const current = await getRewardsJSON();
    if (!current) return false;
    if (!Array.isArray(current.json[playerId])) current.json[playerId] = [];
    current.json[playerId].push(rewardObj);
    return await saveRewardsJSON(current.json, current.sha);
  });
}

// =============================================================================
// ROTAS HTTP: /health, /clear E /trade/*
// =============================================================================
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    tradeDb: tradeDb.isReady(),
    botReady: client.isReady()
  });
});

app.get("/clear", async (req, res) => {
  const playerId = req.query.playerId;
  console.log(`-> Rota GET /clear acionada para o ID: [${playerId}]`);

  const targetId = parsePlayerId(playerId);
  if (!targetId) {
    return res.status(400).json({ success: false, error: "playerId invalido ou ausente" });
  }

  try {
    const result = await withGithubLock(async () => {
      const current = await getRewardsJSON();
      if (!current) return { ok: false, error: "Falha ao ler rewards.json no GitHub" };

      let foundKey = null;
      for (const key of Object.keys(current.json)) {
        const cleanKey = String(key).replace(/\u00A0/g, "").replace(/\D/g, "").padStart(5, "0");
        if (cleanKey === targetId) {
          foundKey = key;
          break;
        }
      }

      if (foundKey) {
        delete current.json[foundKey];
        const saved = await saveRewardsJSON(current.json, current.sha);
        if (!saved) return { ok: false, error: "Falha ao salvar rewards.json no GitHub" };
        console.log(`-> Recompensas limpas com sucesso para a chave: "${foundKey}"`);
        return { ok: true, message: "Removido com sucesso" };
      }

      console.log(`-> Nenhuma entrada encontrada para o ID: ${targetId}`);
      return { ok: true, message: "ID processado" };
    });

    if (!result.ok) {
      return res.status(502).json({ success: false, error: result.error });
    }
    return res.json({ success: true, message: result.message });
  } catch (err) {
    console.error("Erro ao limpar recompensas no GitHub:", err);
    return res.status(500).json({ success: false, error: "Erro ao limpar recompensas" });
  }
});

// Monta as 6 rotas do sistema de Trocas Diretas (script 002)
app.use("/trade", tradeRoutes);

// =============================================================================
// COMANDOS DO DISCORD (PROTEGIDOS PARA STAFF)
// =============================================================================
client.on("messageCreate", async (msg) => {
  if (msg.author.bot || !msg.content) return;

  const args = msg.content.trim().split(/\s+/);
  const command = args[0].toLowerCase();

  const KNOWN_COMMANDS = new Set([
    "!ajuda", "!help",
    "!give", "!item", "!equip", "!coins", "!bp", "!rp", "!money", "!passxp",
    "!tradelog", "!unlocktrade", "!canceltrade"
  ]);
  if (!KNOWN_COMMANDS.has(command)) return;

  if (command === "!ajuda" || command === "!help") {
    return msg.reply(
      "**Comandos de Recompensas (Staff):**\n" +
      "• `!give <ID> <ESPECIE> <LEVEL> [TIER] [shiny|supershiny]`\n" +
      "  Tiers: `comum`, `incomum`, `raro`, `epico`, `lendario`, `mitico`, `cosmico`, `ascendido`\n" +
      "• `!item <ID> <ITEM> <QTD> [TIER 1-8] [RARIDADE] [AURA 0-3] [MAESTRIA m1-m50/max] [TEMA]`\n" +
      "• `!equip <ID> <ITEM> <TIER 1-8> [RARIDADE] [AURA 0-3] [MAESTRIA m1-m50/max] [TEMA]`\n" +
      "• `!coins <ID> <QTD>` | `!bp <ID> <QTD>` | `!rp <ID> <QTD>` | `!money <ID> <QTD>` | `!passxp <ID> <QTD>`\n\n" +
      "**Comandos de Trocas (Staff):**\n" +
      "• `!tradelog <CODIGO | PUBLIC_ID | SAVE_ID>` — Audita oferta, save e alertas\n" +
      "• `!unlocktrade <SAVE_ID | PUBLIC_ID>` — Destrava save apos crash (1 resync)\n" +
      "• `!canceltrade <CODIGO>` — Cancela oferta e libera custodia"
    );
  }

  // Trava administrativa obrigatória
  if (!isStaffMember(msg)) {
    return msg.reply("Sem permissao. Apenas administradores podem usar este comando.");
  }

  // ---------------------------------------------------------------------------
  // !give <ID> <ESPECIE> <LEVEL> [TIER] [shiny|supershiny]
  // ---------------------------------------------------------------------------
  if (command === "!give") {
    if (args.length < 4) {
      return msg.reply("Uso: `!give <ID> <ESPECIE> <LEVEL> [TIER opcional] [shiny|supershiny]`");
    }

    const playerId = parsePlayerId(args[1]);
    if (!playerId) return msg.reply("Erro: Public ID invalido. Use apenas numeros (ate 5 digitos).");

    const species = args[2].toUpperCase();
    const level = parseInt(args[3], 10);
    if (isNaN(level) || level <= 0) {
      return msg.reply("Erro: O nivel do Pokemon precisa ser um numero valido maior que 0.");
    }

    let tier = null;
    let shiny = false;
    let superShiny = false;

    for (const rawOpt of args.slice(4)) {
      const clean = normalizeText(rawOpt);
      if (clean === "aleatorio" || clean === "random") continue;
      if (clean === "supershiny" || clean === "super_shiny" || clean === "ss") {
        shiny = true;
        superShiny = true;
        continue;
      }
      if (clean === "shiny" || clean === "s") {
        shiny = true;
        continue;
      }
      if (POKEMON_TIERS[clean]) {
        tier = POKEMON_TIERS[clean];
        continue;
      }
      return msg.reply(
        `Parametro invalido: \`${rawOpt}\`.\n` +
        "Tiers: `comum`, `incomum`, `raro`, `epico`, `lendario`, `mitico`, `cosmico`, `ascendido` | Flags: `shiny`, `supershiny`."
      );
    }

    const reward = { type: "pokemon", species, level };
    if (tier) reward.tier = tier;
    if (shiny) reward.shiny = true;
    if (superShiny) reward.super_shiny = true;

    const ok = await pushReward(playerId, reward);
    const tierTxt = tier ? ` [Tier: ${tier.toUpperCase()}]` : " [Tier: Aleatorio]";
    const shTxt = superShiny ? " [SUPER SHINY]" : shiny ? " [SHINY]" : "";
    return msg.reply(ok ? `Pokemon ${species} Nv.${level}${tierTxt}${shTxt} enviado para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // !item <ID> <ITEM> <QTD> [TIER] [RARIDADE] [AURA] [MAESTRIA] [TEMA]
  // ---------------------------------------------------------------------------
  if (command === "!item") {
    if (args.length < 4) {
      return msg.reply(
        "Uso:\n" +
        "• Item normal: `!item <ID> <NOME_ITEM> <QTD>`\n" +
        "• Diablo Equip: `!item <ID> <NOME_ITEM> <QTD> <TIER 1-8> [RARIDADE] [AURA 0-3] [MAESTRIA m1-m50/max] [TEMA]`"
      );
    }

    const playerId = parsePlayerId(args[1]);
    if (!playerId) return msg.reply("Erro: Public ID invalido. Use apenas numeros (ate 5 digitos).");

    const item = args[2].toUpperCase();
    const qty = parseInt(args[3], 10);
    if (isNaN(qty) || qty <= 0) {
      return msg.reply("Erro: A quantidade do item precisa ser um numero valido.");
    }

    if (!args[4]) {
      const ok = await pushReward(playerId, { type: "item", item, qty });
      return msg.reply(ok ? `${qty}x ${item} enviados para ${playerId}!` : "Erro ao salvar no GitHub.");
    }

    const tier = parseDiabloTier(args[4]);
    if (!tier) {
      return msg.reply(`Tier de equipamento invalido: \`${args[4]}\`. Use de \`1\` a \`8\` (ou \`I\` a \`VIII\`).`);
    }

    const opt = parseOptionalEquipArgs(args.slice(5));
    if (opt.error) return msg.reply(opt.error);

    const reward = {
      type: "diablo_equip",
      item,
      qty,
      tier,
      rarity: opt.rarity,
      aura: opt.aura,
      theme: opt.theme
    };
    if (opt.mastery !== null) reward.mastery = opt.mastery;

    const ok = await pushReward(playerId, reward);
    return msg.reply(ok ? `${qty}x ${item} (${formatEquipExtras(tier, opt)}) enviado para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // !equip <ID> <ITEM> <TIER> [RARIDADE] [AURA] [MAESTRIA] [TEMA]
  // ---------------------------------------------------------------------------
  if (command === "!equip") {
    if (args.length < 4) {
      return msg.reply("Uso: `!equip <ID> <NOME_ITEM> <TIER 1-8> [RARIDADE] [AURA 0-3] [MAESTRIA m1-m50/max] [TEMA]`");
    }

    const playerId = parsePlayerId(args[1]);
    if (!playerId) return msg.reply("Erro: Public ID invalido. Use apenas numeros (ate 5 digitos).");

    const item = args[2].toUpperCase();
    const tier = parseDiabloTier(args[3]);
    if (!tier) return msg.reply(`Tier invalido: \`${args[3]}\`. Use de \`1\` a \`8\` (ou \`I\` a \`VIII\`).`);

    const opt = parseOptionalEquipArgs(args.slice(4));
    if (opt.error) return msg.reply(opt.error);

    const reward = {
      type: "diablo_equip",
      item,
      qty: 1,
      tier,
      rarity: opt.rarity,
      aura: opt.aura,
      theme: opt.theme
    };
    if (opt.mastery !== null) reward.mastery = opt.mastery;

    const ok = await pushReward(playerId, reward);
    return msg.reply(ok ? `Equipamento ${item} (${formatEquipExtras(tier, opt)}) enviado para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // Moedas e Pontos suportados pelo 001: !coins | !bp | !rp | !money | !passxp
  // ---------------------------------------------------------------------------
  const CURRENCY_MAP = {
    "!coins":  { type: "coins",     label: "Saiyan Coins" },
    "!bp":     { type: "bp",        label: "BP" },
    "!rp":     { type: "rp",        label: "RP" },
    "!money":  { type: "money",     label: "Dinheiro ($)" },
    "!passxp": { type: "season_xp", label: "Season Pass XP" }
  };

  if (CURRENCY_MAP[command]) {
    if (args.length < 3) return msg.reply(`Uso: \`${command} <ID> <QUANTIDADE>\``);
    const playerId = parsePlayerId(args[1]);
    if (!playerId) return msg.reply("Erro: Public ID invalido. Use apenas numeros (ate 5 digitos).");

    const amount = parseInt(args[2], 10);
    if (isNaN(amount) || amount <= 0) return msg.reply("Erro: A quantidade precisa ser um numero valido maior que 0.");

    const cfg = CURRENCY_MAP[command];
    const ok = await pushReward(playerId, { type: cfg.type, amount });
    return msg.reply(ok ? `${amount} ${cfg.label} enviados para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // STAFF TROCAS: !tradelog <CODIGO | PUBLIC_ID | SAVE_ID>
  // ---------------------------------------------------------------------------
  if (command === "!tradelog") {
    if (!args[1]) return msg.reply("Uso: `!tradelog <TR-XXXX | PUBLIC_ID | SAVE_ID>`");

    try {
      const rep = await tradeDb.getTradeReport(args[1]);
      if (!rep.ok) return msg.reply(`Erro: ${rep.error}`);

      if (rep.mode === "offer") {
        if (!rep.offer) return msg.reply(`Nenhuma oferta encontrada com o codigo \`${args[1].toUpperCase()}\`.`);
        const o = rep.offer;
        const lines = [
          `**Oferta \`${o.code}\`** | Status: \`${o.status}\``,
          `Criador: **${o.creator_name}** (ID \`${o.creator_public_id}\` | \`${o.creator_save_id}\`)`,
          `Pokemon A: \`${o.pokemon_a?.species} Lv.${o.pokemon_a?.level}\` (\`${o.pokemon_a?.uid}\`)`
        ];
        if (o.partner_save_id) {
          lines.push(`Parceiro: **${o.partner_name}** (ID \`${o.partner_public_id}\` | \`${o.partner_save_id}\`)`);
          lines.push(`Pokemon B: \`${o.pokemon_b?.species} Lv.${o.pokemon_b?.level}\` (\`${o.pokemon_b?.uid}\`)`);
        }
        if (rep.logs.length > 0) {
          lines.push("\n**Eventos recentes:**");
          for (const l of rep.logs.slice(0, 5)) {
            lines.push(`• \`${l.event_type}\` — ${l.summary || "-"}`);
          }
        }
        return msg.reply(lines.join("\n"));
      }

      if (rep.saves.length === 0) {
        return msg.reply(`Nenhum registro de troca encontrado para \`${args[1]}\`.`);
      }

      const lines = ["**Saves encontrados:**"];
      for (const s of rep.saves) {
        const lockTxt = s.locked ? `🔒 BLOQUEADO (${s.lock_reason || "fraude"})` : s.resync_allowed ? "🟡 RESYNC LIBERADO" : "🟢 OK";
        lines.push(`• \`${s.save_id}\` | **${s.trainer_name}** (ID \`${s.public_id}\`) | seq \`${s.seq}\` | ${lockTxt}`);
      }
      if (rep.offers.length > 0) {
        lines.push("\n**Ultimas ofertas:**");
        for (const o of rep.offers.slice(0, 5)) {
          lines.push(`• \`${o.code}\` [${o.status}] — ${o.creator_name} <-> ${o.partner_name || "aguardando"}`);
        }
      }
      if (rep.logs.length > 0) {
        lines.push("\n**Ultimos logs:**");
        for (const l of rep.logs.slice(0, 5)) {
          lines.push(`• \`${l.event_type}\` (${l.code || "-"}) — ${l.summary || "-"}`);
        }
      }
      return msg.reply(lines.join("\n"));
    } catch (err) {
      console.error("[!tradelog ERR]", err);
      return msg.reply("Erro ao consultar logs de troca.");
    }
  }

  // ---------------------------------------------------------------------------
  // STAFF TROCAS: !unlocktrade <SAVE_ID | PUBLIC_ID>
  // ---------------------------------------------------------------------------
  if (command === "!unlocktrade") {
    if (!args[1]) return msg.reply("Uso: `!unlocktrade <SAVE_ID | PUBLIC_ID>`");

    try {
      const res = await tradeDb.unlockSave(args[1], msg.author.tag);
      if (!res.ok) return msg.reply(res.error);
      return msg.reply(
        `Save \`${res.save.save_id}\` (**${res.save.trainer_name}**, ID \`${res.save.public_id}\`) destravado! ` +
        `Um resync unico de \`seq/nonce\` foi liberado para a proxima acao.`
      );
    } catch (err) {
      console.error("[!unlocktrade ERR]", err);
      return msg.reply("Erro ao destravar save.");
    }
  }

  // ---------------------------------------------------------------------------
  // STAFF TROCAS: !canceltrade <CODIGO>
  // ---------------------------------------------------------------------------
  if (command === "!canceltrade") {
    if (!args[1]) return msg.reply("Uso: `!canceltrade <TR-XXXX>`");

    try {
      const res = await tradeDb.adminCancelOffer(args[1], msg.author.tag);
      if (!res.ok) return msg.reply(res.error);
      const o = res.offer;
      return msg.reply(
        `Oferta \`${o.code}\` cancelada (status anterior: \`${o.status}\`) e custodia liberada.\n` +
        `Criador: **${o.creator_name}** (ID \`${o.creator_public_id}\`) | Pokemon A: \`${o.pokemon_a?.species} Lv.${o.pokemon_a?.level}\``
      );
    } catch (err) {
      console.error("[!canceltrade ERR]", err);
      return msg.reply("Erro ao cancelar oferta.");
    }
  }
});

client.on("ready", () => {
  console.log(`Bot online como ${client.user.tag}`);
});

// =============================================================================
// INICIALIZAÇÃO (BANCO + HTTP + DISCORD)
// =============================================================================
async function start() {
  try {
    await tradeDb.initSchema();
  } catch (err) {
    console.error("[Startup] Falha ao inicializar PostgreSQL:", err.message);
  }

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Servidor web ativo em 0.0.0.0:${PORT}`);
  });

  if (process.env.DISCORD_TOKEN) {
    client.login(process.env.DISCORD_TOKEN);
  } else {
    console.warn("[Startup] DISCORD_TOKEN ausente — rodando apenas API HTTP.");
  }
}

start();
