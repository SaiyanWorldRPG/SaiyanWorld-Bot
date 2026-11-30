// =============================================================================
// BOT DO DISCORD + SERVIDOR WEB INTEGRADO COM O JOGO (EXPANDIDO: TIERS + DIABLO)
// =============================================================================
const { Octokit } = require("@octokit/rest");
const { Client, GatewayIntentBits } = require("discord.js");
const express = require("express");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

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

const POKEMON_TIERS = {
  comum: "comum",       common: "comum",
  incomum: "incomum",   uncommon: "incomum",
  raro: "raro",         rare: "raro",
  epico: "epico",       epic: "epico",
  lendario: "lendario", legendary: "lendario",
  mitico: "mitico",     mythic: "mitico",
  cosmico: "cosmico",   cosmic: "cosmico",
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
  let theme = null;

  for (const rawArg of extraArgs) {
    const clean = normalizeText(rawArg);
    if (!clean || clean === "-" || clean === "padrao" || clean === "default") continue;

    if (DIABLO_RARITIES[clean]) {
      rarity = DIABLO_RARITIES[clean];
    } else if (DIABLO_THEMES[clean]) {
      theme = DIABLO_THEMES[clean];
    } else if (/^(aura)?[0-3]$/.test(clean)) {
      aura = parseInt(clean.replace("aura", ""), 10);
    } else {
      return { error: `Parâmetro opcional inválido: \`${rawArg}\`.` };
    }
  }

  return { rarity, aura, theme };
}

// =============================================================================
// FUNÇÕES AUXILIARES GITHUB
// =============================================================================
async function getRewardsJSON() {
  try {
    const res = await octokit.repos.getContent({
      owner,
      repo,
      path: filePath
    });
    const content = Buffer.from(res.data.content, "base64").toString("utf8");
    return { json: JSON.parse(content), sha: res.data.sha };
  } catch (err) {
    console.error("Erro ao baixar rewards.json:", err);
    return { json: {}, sha: null };
  }
}

async function saveRewardsJSON(newJSON, sha) {
  try {
    const contentEncoded = Buffer.from(JSON.stringify(newJSON, null, 2)).toString("base64");
    await octokit.repos.createOrUpdateFileContents({
      owner,
      repo,
      path: filePath,
      message: "Atualizar recompensas via Servidor/Bot",
      content: contentEncoded,
      sha
    });
    return true;
  } catch (err) {
    console.error("Erro ao salvar rewards.json:", err);
    return false;
  }
}

async function pushReward(playerId, rewardObj) {
  const { json, sha } = await getRewardsJSON();
  if (!json[playerId]) json[playerId] = [];
  json[playerId].push(rewardObj);
  return await saveRewardsJSON(json, sha);
}

// =============================================================================
// ROTA /clear (Chamada pelo jogo RPG Maker via GET)
// =============================================================================
app.get("/clear", async (req, res) => {
  const playerId = req.query.playerId;
  console.log(`-> Rota GET /clear acionada para o ID: [${playerId}]`);

  if (!playerId) {
    return res.status(400).json({ success: false, error: "playerId ausente" });
  }

  try {
    const { json, sha } = await getRewardsJSON();
    const targetId = String(playerId).replace(/\D/g, "");
    let foundKey = null;

    for (const key of Object.keys(json)) {
      const cleanKey = String(key).replace(/\u00A0/g, "").replace(/\D/g, "").trim();
      if (cleanKey === targetId) {
        foundKey = key;
        break;
      }
    }

    if (foundKey) {
      delete json[foundKey];
      const success = await saveRewardsJSON(json, sha);
      if (success) {
        console.log(`-> Recompensas limpas com sucesso para a chave: "${foundKey}"`);
        return res.json({ success: true, message: "Removido com sucesso" });
      }
    } else {
      console.log(`-> Nenhuma entrada encontrada para o ID: ${targetId}`);
    }

    return res.json({ success: true, message: "ID processado" });
  } catch (err) {
    console.error("Erro ao limpar recompensas no GitHub:", err);
    res.status(500).json({ success: false, error: "Erro ao limpar recompensas" });
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Servidor web e Bot do Discord ativos!");
});

// =============================================================================
// COMANDOS DO DISCORD
// =============================================================================
client.on("messageCreate", async (msg) => {
  if (msg.author.bot) return;

  const args = msg.content.trim().split(/\s+/);
  const command = args[0].toLowerCase();

  // ---------------------------------------------------------------------------
  // !ajuda
  // ---------------------------------------------------------------------------
  if (command === "!ajuda" || command === "!help") {
    return msg.reply(
      "**Comandos disponíveis:**\n" +
      "• `!give <ID> <ESPECIE> <LEVEL> [TIER]`\n" +
      "  Tiers: `comum`, `incomum`, `raro`, `epico`, `lendario`, `mitico`, `cosmico`, `ascendido` (opcional)\n" +
      "• `!item <ID> <ITEM> <QTD> [TIER 1-8] [RARIDADE] [AURA 0-3] [TEMA]`\n" +
      "  Sem Tier = item normal na mochila | Com Tier = Equipamento Diablo\n" +
      "• `!equip <ID> <ITEM> <TIER 1-8> [RARIDADE] [AURA 0-3] [TEMA]`\n" +
      "  Raridades: `common`, `uncommon`, `rare`, `epic`, `legendary`, `mythic`, `celestial`, `cosmic`\n" +
      "  Temas: `combat`, `elemental`, `saiyan`, `synergy`\n" +
      "• `!coins <ID> <QUANTIDADE>`"
    );
  }

  // ---------------------------------------------------------------------------
  // !give <ID> <ESPECIE> <LEVEL> [TIER]
  // ---------------------------------------------------------------------------
  if (command === "!give") {
    if (args.length < 4) {
      return msg.reply("Uso: `!give [ID] [ESPECIE] [LEVEL] [TIER opcional]` (Ex: `!give 54596 charmander 15 lendario`)");
    }

    const playerId = args[1].padStart(5, "0");
    const species = args[2].toUpperCase();
    const level = parseInt(args[3], 10);

    if (isNaN(level) || level <= 0) {
      return msg.reply("Erro: O nível do Pokémon precisa ser um número válido maior que 0.");
    }

    let tier = null;
    if (args[4]) {
      const cleanTier = normalizeText(args[4]);
      if (cleanTier !== "aleatorio" && cleanTier !== "random") {
        tier = POKEMON_TIERS[cleanTier];
        if (!tier) {
          return msg.reply(
            `Tier inválido: \`${args[4]}\`.\n` +
            "Use: `comum`, `incomum`, `raro`, `epico`, `lendario`, `mitico`, `cosmico`, `ascendido` ou `aleatorio`."
          );
        }
      }
    }

    const reward = { type: "pokemon", species, level };
    if (tier) reward.tier = tier;

    console.log(`Enviando Pokémon ${species} Nv.${level} [Tier: ${tier || "aleatorio"}] para ${playerId}`);
    const ok = await pushReward(playerId, reward);
    const tierTxt = tier ? ` [Tier: ${tier.toUpperCase()}]` : " [Tier: Aleatório]";
    return msg.reply(ok ? `Pokémon ${species} Nv.${level}${tierTxt} enviado para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // !item <ID> <ITEM> <QUANTIDADE> [TIER] [RARIDADE] [AURA] [TEMA]
  // ---------------------------------------------------------------------------
  if (command === "!item") {
    if (args.length < 4) {
      return msg.reply(
        "Uso:\n" +
        "• Item normal: `!item [ID] [NOME_ITEM] [QTD]`\n" +
        "• Equipamento Diablo: `!item [ID] [NOME_ITEM] [QTD] [TIER 1-8] [RARIDADE] [AURA 0-3] [TEMA]`"
      );
    }

    const playerId = args[1].padStart(5, "0");
    const item = args[2].toUpperCase();
    const qty = parseInt(args[3], 10);

    if (isNaN(qty) || qty <= 0) {
      return msg.reply("Erro: A quantidade do item precisa ser um número válido.");
    }

    // Se NÃO informou Tier -> Item normal da mochila
    if (!args[4]) {
      console.log(`Enviando ${qty}x ${item} para o jogador ${playerId}`);
      const ok = await pushReward(playerId, { type: "item", item, qty });
      return msg.reply(ok ? `${qty}x ${item} enviados para ${playerId}!` : "Erro ao salvar no GitHub.");
    }

    // Se informou Tier -> Equipamento Diablo customizado
    const tier = parseDiabloTier(args[4]);
    if (!tier) {
      return msg.reply(`Tier de equipamento inválido: \`${args[4]}\`. Use de \`1\` a \`8\` (ou \`I\` a \`VIII\`).`);
    }

    const opt = parseOptionalEquipArgs(args.slice(5));
    if (opt.error) {
      return msg.reply(
        `${opt.error}\n` +
        "Raridades: `common`, `uncommon`, `rare`, `epic`, `legendary`, `mythic`, `celestial`, `cosmic`\n" +
        "Aura: `0` a `3` | Temas: `combat`, `elemental`, `saiyan`, `synergy`"
      );
    }

    const reward = {
      type: "diablo_equip",
      item,
      qty,
      tier,
      rarity: opt.rarity,
      aura: opt.aura,
      theme: opt.theme
    };

    console.log(`Enviando ${qty}x Equipamento ${item} (Tier ${tier}) para ${playerId}`, reward);
    const ok = await pushReward(playerId, reward);

    const extras = [
      `Tier ${tier}`,
      opt.rarity ? `Raridade: ${opt.rarity}` : null,
      opt.aura > 0 ? `Aura Nv.${opt.aura}` : null,
      opt.theme ? `Tema: ${opt.theme}` : null
    ].filter(Boolean).join(" | ");

    return msg.reply(ok ? `${qty}x ${item} (${extras}) enviado para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // !equip <ID> <ITEM> <TIER> [RARIDADE] [AURA] [TEMA]  (atalho para 1 unidade)
  // ---------------------------------------------------------------------------
  if (command === "!equip") {
    if (args.length < 4) {
      return msg.reply("Uso: `!equip [ID] [NOME_ITEM] [TIER 1-8] [RARIDADE] [AURA 0-3] [TEMA]`");
    }

    const playerId = args[1].padStart(5, "0");
    const item = args[2].toUpperCase();
    const tier = parseDiabloTier(args[3]);

    if (!tier) {
      return msg.reply(`Tier inválido: \`${args[3]}\`. Use de \`1\` a \`8\` (ou \`I\` a \`VIII\`).`);
    }

    const opt = parseOptionalEquipArgs(args.slice(4));
    if (opt.error) {
      return msg.reply(opt.error);
    }

    const reward = {
      type: "diablo_equip",
      item,
      qty: 1,
      tier,
      rarity: opt.rarity,
      aura: opt.aura,
      theme: opt.theme
    };

    console.log(`Enviando Equipamento ${item} (Tier ${tier}) para ${playerId}`, reward);
    const ok = await pushReward(playerId, reward);

    const extras = [
      `Tier ${tier}`,
      opt.rarity ? `Raridade: ${opt.rarity}` : null,
      opt.aura > 0 ? `Aura Nv.${opt.aura}` : null,
      opt.theme ? `Tema: ${opt.theme}` : null
    ].filter(Boolean).join(" | ");

    return msg.reply(ok ? `Equipamento ${item} (${extras}) enviado para ${playerId}!` : "Erro ao salvar no GitHub.");
  }

  // ---------------------------------------------------------------------------
  // !coins <ID> <QUANTIDADE>
  // ---------------------------------------------------------------------------
  if (command === "!coins") {
    if (args.length < 3) {
      return msg.reply("Uso incorreto! Use: `!coins [ID] [QUANTIDADE]`");
    }

    const playerId = args[1].padStart(5, "0");
    const amount = parseInt(args[2], 10);

    if (isNaN(amount) || amount <= 0) {
      return msg.reply("Erro: A quantidade de coins precisa ser um número válido.");
    }

    console.log(`Enviando ${amount} Saiyan Coins para o jogador ${playerId}`);
    const ok = await pushReward(playerId, { type: "coins", amount });
    return msg.reply(ok ? `${amount} Saiyan Coins enviadas para ${playerId}!` : "Erro ao salvar no GitHub.");
  }
});

client.on("ready", () => {
  console.log(`Bot online como ${client.user.tag}`);
});

client.login(process.env.DISCORD_TOKEN);
