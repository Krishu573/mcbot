require('dotenv').config();
const http = require('http');

// Render Web Service HTTP Keep-Alive (must bind 0.0.0.0 early)
const httpPort = Number(process.env.PORT) || 10000;
const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(req.url && req.url.startsWith('/ping') ? 'ok' : 'mc-stealth-bot running');
});
httpServer.on('error', (err) => {
  console.log('[HTTP] Server error:', err.message);
});
httpServer.listen(httpPort, '0.0.0.0', () => {
  console.log(`[HTTP] Keep-alive listening on 0.0.0.0:${httpPort}`);
});

const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { plugin: collectBlock } = require('mineflayer-collectblock');
const { plugin: tool } = require('mineflayer-tool');
const nbt = require('prismarine-nbt');
const { Client, GatewayIntentBits, Partials } = require('discord.js');

const STATE_FILE = path.join(__dirname, 'state.json');

function normalizePvpMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'technoblade' || v === 'techno') return 'technoblade';
  if (v === 'aggressive' || v === 'aggro') return 'aggressive';
  return 'legit';
}

// ---------------- Config & Persistent State ----------------
const cfg = {
  host: (process.env.MC_HOST || '').trim(),
  port: Number(process.env.MC_PORT || 25565),
  version: (process.env.MC_VERSION || '1.21.4').trim(),
  username: (process.env.BOT_USERNAME || '').trim(),
  password: process.env.BOT_PASSWORD || '',
  auth: (process.env.BOT_AUTH || 'offline').trim(),
  alreadyRegistered: process.env.BOT_ALREADY_REGISTERED === 'true',
  registerConfirm: process.env.REGISTER_CONFIRM !== 'false',
  dialogSendCancel: process.env.DIALOG_SEND_CANCEL === 'true',
  ownerMc: (process.env.OWNER_MC_USERNAME || '').trim(),
  skyHome: (process.env.SKY_HOME_NAME || 'base').trim().toLowerCase(),
  groundHome: (process.env.GROUND_HOME_NAME || 'ground').trim().toLowerCase(),
  discordToken: (process.env.DISCORD_TOKEN || '').trim().replace(/^["']|["']$/g, ''),
  discordOwnerId: (process.env.DISCORD_OWNER_ID || '').trim(),
  schedulerEnabled: process.env.SCHEDULER_ENABLED !== 'false',
  onlineMin: Number(process.env.ONLINE_MIN_MINS || 25),
  onlineMax: Number(process.env.ONLINE_MAX_MINS || 65),
  offlineMin: Number(process.env.OFFLINE_MIN_MINS || 20),
  offlineMax: Number(process.env.OFFLINE_MAX_MINS || 55),
  activeStart: Number(process.env.ACTIVE_HOUR_START ?? 0),
  activeEnd: Number(process.env.ACTIVE_HOUR_END ?? 24),
  // Pro Combat & Combat-Tag Settings
  combatTagSeconds: Number(process.env.COMBAT_TAG_SECONDS || 15),
  combatTagMobs: process.env.COMBAT_TAG_MOBS === 'true',
  autoDefend: process.env.AUTO_DEFEND !== 'false',
  autoTotem: process.env.AUTO_TOTEM !== 'false',
  autoPearls: process.env.AUTO_PEARLS !== 'false',
  autoPotions: process.env.AUTO_POTIONS !== 'false',
  autoCrossbow: process.env.AUTO_CROSSBOW !== 'false',
  autoBow: process.env.AUTO_BOW !== 'false',
  autoPillar: process.env.AUTO_PILLAR !== 'false',
  autoWater: process.env.AUTO_WATER !== 'false',
  autoLava: process.env.AUTO_LAVA !== 'false',
  autoMilk: process.env.AUTO_MILK !== 'false',
  autoBlastDefense: process.env.AUTO_BLAST_DEFENSE !== 'false',
  maxPillarHeight: Number(process.env.MAX_PILLAR_HEIGHT || 24),
  pvpMode: normalizePvpMode(process.env.PVP_MODE),
  pvpCrits: (process.env.PVP_CRITS || 'on').trim().toLowerCase() !== 'off',
};

if (!cfg.host || !cfg.username || !cfg.discordToken || !cfg.discordOwnerId) {
  console.error('[FATAL] Missing required values in .env (MC_HOST, BOT_USERNAME, DISCORD_TOKEN, DISCORD_OWNER_ID).');
  process.exit(1);
}
if (!cfg.password) {
  console.warn('[WARN] BOT_PASSWORD is empty in .env — auto /register and /login will be skipped.');
}

function loadState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      registered: Boolean(data.registered),
      homes: data.homes && typeof data.homes === 'object' ? data.homes : {},
      registeredUsers:
        data.registeredUsers && typeof data.registeredUsers === 'object'
          ? data.registeredUsers
          : undefined,
    };
  } catch {
    return { registered: false, homes: {} };
  }
}

function saveState(nextState) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(nextState, null, 2));
  } catch (err) {
    console.log('[STATE] Could not save state.json:', err.message);
  }
}

const state = loadState();

function getUserKey() {
  return cfg.username.toLowerCase();
}

function isUserRegistered() {
  const key = getUserKey();
  if (state.registeredUsers && typeof state.registeredUsers[key] === 'boolean') {
    return state.registeredUsers[key];
  }
  if (cfg.alreadyRegistered) return true;
  if (!state.registeredUsers && state.registered) return true;
  return false;
}

function markRegistered(val) {
  const key = getUserKey();
  state.registered = Boolean(val);
  state.registeredUsers = state.registeredUsers || {};
  state.registeredUsers[key] = Boolean(val);
  saveState(state);
}

// ---------------- Utility Helpers ----------------
const rand = (min, max) => min + Math.random() * (max - min);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randDelay = (minMs, maxMs) => sleep(Math.floor(rand(minMs, maxMs)));
const wrapAngle = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

const safeJson = (val) => {
  try {
    return JSON.stringify(val, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  } catch {
    return String(val);
  }
};

function simplifyNbt(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if ('value' in val && 'type' in val) {
    try {
      return nbt.simplify(val);
    } catch {
      return val;
    }
  }
  return val;
}

function extractText(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) return val.map(extractText).filter(Boolean).join('');
  if (typeof val === 'object') {
    if (typeof val.toString === 'function') {
      const str = val.toString();
      if (str && str !== '[object Object]') return str.trim();
    }
    const obj = 'type' in val && 'value' in val ? simplifyNbt(val) : val;
    if (typeof obj !== 'object' || obj === null) return extractText(obj);
    const parts = [];
    if (typeof obj.text === 'string' && obj.text) parts.push(obj.text);
    if (Array.isArray(obj.with) && obj.with.length) {
      parts.push(obj.with.map(extractText).filter(Boolean).join(' '));
    } else if (obj.translate) {
      parts.push(String(obj.translate));
    }
    if (Array.isArray(obj.extra) && obj.extra.length) {
      parts.push(obj.extra.map(extractText).filter(Boolean).join(''));
    }
    return parts.join(' ').trim() || safeJson(obj);
  }
  return String(val);
}

function isLikelyPlayerChat(msg, position) {
  if (position === 'chat') return true;
  const trimmed = (msg || '').trim();
  return /^<[^>]+>\s/.test(trimmed);
}

// ---------------- Runtime Flags ----------------
let bot = null;
let currentMovements = null;
let sessionTimer = null;
let reconnectTimer = null;
let idleTimer = null;
let eatInterval = null;
let combatMonitorInterval = null;
let spawnAuthTimer = null;

let manualHoldOffline = false;
let manualDigOff = false;
let forceStayOnline = false;
let pendingScheduledLogout = false;
let pendingManualLogout = false;
let autoSleep = true;
let autoDefend = cfg.autoDefend;
let pvpMode = cfg.pvpMode;
let combatAllowCrits = cfg.pvpCrits;

let isEating = false;
let isEquippingArmor = false;
let isFighting = false;
let isTryingToSleep = false;
let lastSleepAttempt = 0;
let busy = false;

let authDone = false;
let authSwitchedMode = false;
let authAttemptsSent = 0;
let authChatForwarded = 0;
let authFailedPause = false;
let pendingAuthMode = null;
let lastAuthSent = 0;

// Combat-tag state (does not auto-return home)
let combatUntil = 0;
let combatSafeAfter = 0;
let lastCombatNotify = 0;
let entitySwingMap = new Map();

// Pro combat state
let combatSessionId = 0;
let combatTarget = null;
let combatRetreating = false; // only true when user manually runs !retreat
let combatNextAttackAt = 0;
let combatSprintResetUntil = 0;
let combatStrafeDir = Math.random() < 0.5 ? 'left' : 'right';
let combatStrafeSwitchAt = 0;
let combatLastStrafeFlipAt = 0;
let combatAimDrift = { x: 0, y: 0, z: 0, nextAt: 0 };
let combatTargetShieldBrokenUntil = 0;
let combatBlocking = false;
let combatBlockStartedAt = 0;
let combatLastOffhandCheck = 0;
let combatLastWeaponCheck = 0;
let combatLastArmorCheck = 0;
let combatWantAxeUntil = 0;
let combatWantAxeForShield = false;
let combatLastDefendTrigger = 0;
let combatLastHealAttempt = 0;
let combatLostSightAt = 0;
let combatHealReset = false;
let combatHealResetStartedAt = 0;
let combatHealWeaveDir = 'left';
let combatHealWeaveAt = 0;
let combatLastHurtAt = 0;
let combatTotemCount = 0;
let combatLastTotemPopAt = 0;
let combatTotemTimer = null;
let combatJumpResetHoldUntil = 0;
let combatComboHits = 0;
let combatTakenStreak = 0;
let combatFallPeakY = 0;
let combatStartY = 0;
let combatLastPearlAt = 0;
let combatLastHealPotAt = 0;
let combatLastBuffPotAt = 0;
let combatLastFireResAt = 0;
let combatLastCrossbowAt = 0;
let combatCrossbowCharging = false;
let combatCrossbowStartAt = 0;
let combatLastBowAt = 0;
let combatBowCharging = false;
let combatBowStartAt = 0;
let combatBowFullDrawMs = 1020;
let combatUsingUtility = false;
let combatNotifiedNoFood = false;
let combatBuffedThisFight = false;

// Hazard & offensive lava counter state
let combatWaterPlacedPos = null;
let combatWaterPickUpAt = 0;
let combatLastWaterAt = 0;
let combatLavaPlacedPos = null;
let combatLavaPickUpAt = 0;
let combatLastLavaAt = 0;
let combatLastWebBreakAt = 0;
let combatLastBlastScanAt = 0;
let combatCachedBlastThreat = null;
let combatLastBlastBlockAt = 0;
let combatSawExplosives = false;
let combatBlastArmorChecked = false;
let combatLastMilkAt = 0;
let combatCleanseReset = false;
let combatCleanseStartedAt = 0;

// Pathing, anti-tree stuck recovery, and anti-pillar state
let combatEquipBusy = false;
let combatPathActive = false;
let combatPathStartedAt = 0;
let combatPathFailedAt = 0;
let combatProgressPos = null;
let combatProgressCheckAt = 0;
let combatDetourUntil = 0;
let combatDetourDir = 'left';
let combatLastObstacleDigAt = 0;
let combatLastPillarAttemptAt = 0;
let combatPillarFailCount = 0;
let combatPillarBackoffUntil = 0;
let combatCritJumpActive = false;
let combatJumpStartedAt = 0;
let combatJumpHoldUntil = 0;
let combatAirborneSince = 0;
const CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint'];
let combatLastControl = {
  forward: false,
  back: false,
  left: false,
  right: false,
  jump: false,
  sprint: false,
};

let discordChannel = null;

process.on('unhandledRejection', (err) => {
  console.log('[WARN] Unhandled rejection:', err?.message || err);
});

// ---------------- Discord Private Controller ----------------
const discord = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

async function notify(text) {
  console.log(`[BOT] ${text}`);
  if (!discordChannel) {
    try {
      const owner = await discord.users.fetch(cfg.discordOwnerId);
      discordChannel = await owner.createDM();
    } catch {
      return;
    }
  }
  discordChannel.send(text.slice(0, 1900)).catch(() => {});
}

// ---------------- Combat-Tag Manager ----------------
function isInCombat() {
  return Date.now() < combatUntil;
}

function getCombatRemainingSec() {
  return Math.max(0, (combatUntil - Date.now()) / 1000);
}

function tagCombat(reason, secondsOverride = null, quiet = false) {
  const secs =
    secondsOverride !== null
      ? Math.min(120, Math.max(1, Number(secondsOverride) || cfg.combatTagSeconds))
      : cfg.combatTagSeconds;
  const now = Date.now();
  const wasInCombat = now < combatUntil;
  const newUntil = now + secs * 1000;
  if (newUntil > combatUntil) {
    combatUntil = newUntil;
    combatSafeAfter = combatUntil + Math.floor(rand(1200, 2200));
  }
  if (!quiet && (!wasInCombat || now - lastCombatNotify > 15_000)) {
    lastCombatNotify = now;
    console.log(`[COMBAT] Tagged (${reason}) for ${secs.toFixed(0)}s.`);
  }
}

function clearCombatTag(reason) {
  if (combatUntil > Date.now()) {
    console.log(`[COMBAT] Tag cleared (${reason}).`);
  }
  combatUntil = 0;
  combatSafeAfter = Date.now() + 900;
}

function inspectTextForCombatTag(rawText) {
  if (!rawText) return;
  const clean = rawText.replace(/§[0-9a-fk-or]/gi, '').trim();
  if (!clean) return;
  const lower = clean.toLowerCase();

  if (
    lower.includes('no longer in combat') ||
    lower.includes('combat tag ended') ||
    lower.includes('combat timer ended') ||
    lower.includes('combat tag expired') ||
    lower.includes('safe to log out') ||
    lower.includes('safe to logout')
  ) {
    clearCombatTag('server message');
    return;
  }

  const mentionsCombat =
    /\bin\s*combat\b/.test(lower) ||
    /\bcombat[\s-]*tag(?:ged)?\b/.test(lower) ||
    /\bcombat[\s-]*timer\b/.test(lower) ||
    lower.includes('do not log out') ||
    lower.includes("don't log out") ||
    lower.includes('do not logout') ||
    lower.includes("don't logout") ||
    (lower.includes('combat') && lower.includes('command'));

  if (!mentionsCombat) return;

  const secMatch = lower.match(/(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/);
  const parsedSecs = secMatch ? Math.ceil(Number(secMatch[1])) : cfg.combatTagSeconds;
  tagCombat('server tag', parsedSecs, true);
}

// ---------------- Scheduler & Active Hours (IST) ----------------
function getCurrentHourIST() {
  const hourStr = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    hour12: false,
  }).format(new Date());
  return Number(hourStr) % 24;
}

function isWithinActiveHours() {
  const h = getCurrentHourIST();
  if (cfg.activeStart <= cfg.activeEnd) {
    return h >= cfg.activeStart && h < cfg.activeEnd;
  }
  return h >= cfg.activeStart || h < cfg.activeEnd;
}

function clearTimers() {
  if (sessionTimer) clearTimeout(sessionTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (idleTimer) clearInterval(idleTimer);
  if (eatInterval) clearInterval(eatInterval);
  if (combatMonitorInterval) clearInterval(combatMonitorInterval);
  if (spawnAuthTimer) clearTimeout(spawnAuthTimer);
  if (combatTotemTimer) clearTimeout(combatTotemTimer);
  sessionTimer = reconnectTimer = idleTimer = eatInterval = combatMonitorInterval = spawnAuthTimer = combatTotemTimer = null;
}

function scheduleNextSession() {
  if (sessionTimer) clearTimeout(sessionTimer);
  sessionTimer = null;
  if (!cfg.schedulerEnabled || forceStayOnline || manualHoldOffline) return;

  const onlineMs = Math.floor(rand(cfg.onlineMin, cfg.onlineMax) * 60_000);
  console.log(`[SCHED] Will disconnect in ${(onlineMs / 60000).toFixed(1)} min.`);
  sessionTimer = setTimeout(() => {
    if (forceStayOnline || manualHoldOffline) return;
    if (isInCombat() || isFighting) {
      pendingScheduledLogout = true;
      notify(
        `Scheduled break delayed — still in combat (${getCombatRemainingSec().toFixed(1)}s left). Staying to fight.`
      );
      return;
    }
    notify('Scheduled break — logging out.');
    disconnectBot(false);
    scheduleReconnectAfterBreak();
  }, onlineMs);
}

function scheduleReconnectAfterBreak() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (manualHoldOffline) return;

  let offlineMs = Math.floor(rand(cfg.offlineMin, cfg.offlineMax) * 60_000);
  if (!isWithinActiveHours()) {
    offlineMs = Math.floor(rand(20, 35) * 60_000);
  }
  console.log(`[SCHED] Next join check in ${(offlineMs / 60000).toFixed(1)} min.`);
  reconnectTimer = setTimeout(() => {
    if (manualHoldOffline) return;
    if (!isWithinActiveHours() && !forceStayOnline) {
      scheduleReconnectAfterBreak();
      return;
    }
    startBot();
  }, offlineMs);
}

function disconnectBot(holdOffline = true) {
  manualHoldOffline = holdOffline;
  pendingScheduledLogout = false;
  pendingManualLogout = false;
  stopCombat(true);
  clearTimers();
  busy = false;
  isEating = false;
  isEquippingArmor = false;
  combatEquipBusy = false;
  combatUsingUtility = false;
  isTryingToSleep = false;
  currentMovements = null;
  combatUntil = 0;

  if (bot) {
    const oldBot = bot;
    bot = null;
    oldBot.removeAllListeners();
    try {
      oldBot.quit('Leaving');
    } catch {}
  }
}

// ---------------- Auth Dialog & One-Time Registration Handler ----------------
function extractDialogCancel(dialogData) {
  const flat = simplifyNbt(dialogData);
  const rawText = safeJson(flat || {}).toLowerCase();
  const isRegister =
    rawText.includes('create an account') ||
    rawText.includes('confirm password') ||
    (rawText.includes('register') && !rawText.includes('login'));

  let cancelAction = flat?.no?.action || null;

  if (!cancelAction && Array.isArray(flat?.actions)) {
    const cancelBtn =
      flat.actions.find((a) => safeJson(a?.label || '').toLowerCase().includes('cancel')) ||
      (flat.actions.length >= 2 ? flat.actions[1] : null);
    cancelAction = cancelBtn?.action || null;
  }

  if (!cancelAction && flat?.exit_action) {
    cancelAction = flat.exit_action;
  }

  return {
    mode: isRegister ? 'register' : 'login',
    cancelAction,
    raw: flat,
  };
}

function sendAuthCommand(instance, forcedMode = null, isModeSwitch = false) {
  if (!instance || bot !== instance || !instance.entity || authDone || authFailedPause) return;
  if (!cfg.password) return;
  if (!isModeSwitch && authAttemptsSent >= 1) return;

  const now = Date.now();
  if (now - lastAuthSent < 4000) return;

  let mode;
  if (forcedMode) {
    mode = !isModeSwitch && forcedMode === 'register' && isUserRegistered() ? 'login' : forcedMode;
  } else {
    mode = isUserRegistered() ? 'login' : pendingAuthMode || 'register';
  }

  authAttemptsSent += 1;
  lastAuthSent = now;

  if (mode === 'register') {
    const cmd = cfg.registerConfirm
      ? `/register ${cfg.password} ${cfg.password}`
      : `/register ${cfg.password}`;
    instance.chat(cmd);
    notify('Sent `/register` (one-time) — waiting for server confirmation.');
  } else {
    instance.chat(`/login ${cfg.password}`);
    notify('Sent `/login` command.');
  }
}

async function handleShowDialog(instance, packet) {
  let info;
  try {
    info = extractDialogCancel(packet?.dialog);
  } catch (err) {
    console.log('[DIALOG] Could not parse dialog packet:', err.message);
    return;
  }

  pendingAuthMode = info.mode;
  console.log(`[DIALOG] Detected ${info.mode} dialog:`, safeJson(info.raw));

  await randDelay(1200, 2200);
  if (bot !== instance) return;

  const act = info.cancelAction;
  if (act) {
    try {
      if (act.id) {
        if (cfg.dialogSendCancel) {
          instance._client.write('custom_click_action', {
            id: String(act.id),
            payload: undefined,
          });
          console.log(`[DIALOG] Sent custom_click_action (${act.id}).`);
        } else {
          console.log(`[DIALOG] Skipped custom_click_action (${act.id}) to avoid DecoderException.`);
        }
      } else if (act.type === 'minecraft:run_command' && act.command && instance.entity) {
        const cmd = act.command.startsWith('/') ? act.command : `/${act.command}`;
        instance.chat(cmd);
      } else if (act.type === 'minecraft:dynamic/run_command' && act.template && instance.entity) {
        const cmd = act.template.startsWith('/') ? act.template : `/${act.template}`;
        instance.chat(cmd);
      }
    } catch (err) {
      console.log('[DIALOG] Cancel action failed (continuing to chat auth):', err.message);
    }
  }

  if (instance.entity && !authDone && authAttemptsSent === 0) {
    if (spawnAuthTimer) {
      clearTimeout(spawnAuthTimer);
      spawnAuthTimer = null;
    }
    await randDelay(1200, 2000);
    if (bot === instance && !authDone) {
      sendAuthCommand(instance);
    }
  }
}

// ---------------- Locator Bar Stealth: Player Head ----------------
const KEEP_ITEMS_RE =
  /(_head|_skull|carved_pumpkin|sword|pickaxe|axe|shovel|hoe|shears|mace|trident|crossbow|bow|arrow|firework_rocket|ender_pearl|splash_potion|potion|water_bucket|lava_bucket|milk_bucket|bucket|honey_bottle|obsidian|crying_obsidian|helmet|chestplate|leggings|boots|shield|totem|cooked_|bread|apple|carrot|potato|steak|porkchop|mutton|chicken|salmon|cod|berries|golden_)/;

async function equipPlayerHead() {
  if (!bot) return false;
  const equipped = bot.inventory.slots[5]; // Helmet slot — reserved for player_head
  if (equipped && equipped.name === 'player_head') return true;
  if (isEating || combatEquipBusy || combatUsingUtility) return false;

  const head = bot.inventory.items().find((i) => i.name === 'player_head');
  if (!head) return false;

  combatEquipBusy = true;
  try {
    await bot.equip(head, 'head');
    console.log('[STEALTH] Equipped player_head (hidden from Locator Bar).');
    return true;
  } catch (err) {
    console.log('[STEALTH] Could not equip player_head:', err.message);
    return false;
  } finally {
    combatEquipBusy = false;
  }
}

// ---------------- 1.21.4 + Legacy Enchantment & Component Parsers ----------------
function parseItemEnchants(item) {
  const map = {};
  if (!item) return map;

  if (Array.isArray(item.enchants)) {
    for (const e of item.enchants) {
      const name = String(e?.name || '').toLowerCase().replace(/^minecraft:/, '');
      const lvl = Number(e?.lvl || 0);
      if (name && lvl > 0) map[name] = Math.max(map[name] || 0, lvl);
    }
  }

  if (Array.isArray(item.components)) {
    for (const comp of item.components) {
      if (comp?.type === 'enchantments' || comp?.type === 'stored_enchantments') {
        const list = comp?.data?.enchantments || comp?.data?.levels || comp?.data;
        if (Array.isArray(list)) {
          for (const e of list) {
            const rawName =
              typeof e?.id === 'number'
                ? String(bot?.registry?.enchantments?.[e.id]?.name || '')
                : String(e?.id ?? e?.name ?? '');
            const cleanName = rawName.toLowerCase().replace(/^minecraft:/, '');
            const lvl = Number(e?.level ?? e?.lvl ?? 0);
            if (cleanName && lvl > 0) map[cleanName] = Math.max(map[cleanName] || 0, lvl);
          }
        }
      }
    }
  }
  return map;
}

function getPotionInfo(item) {
  if (!item || (item.name !== 'splash_potion' && item.name !== 'potion')) return null;
  let metaText = '';
  try {
    if (Array.isArray(item.components)) {
      const pComp = item.components.find((c) => c?.type === 'potion_contents');
      if (pComp) metaText = safeJson(pComp.data).toLowerCase();
    }
    if (!metaText && item.nbt) {
      metaText = safeJson(simplifyNbt(item.nbt)).toLowerCase();
    }
  } catch {
    return null;
  }
  if (!metaText) return null;
  if (/(harming|poison|weakness|slowness|oozing|infested|weaving|wind_charged)/.test(metaText)) {
    return null;
  }
  const isSplash = item.name === 'splash_potion';
  if (/\b(?:minecraft:)?(?:long_)?fire_resistance\b/.test(metaText)) return { kind: 'fire_resistance', isSplash };
  if (/\b(?:minecraft:)?strong_healing\b|\b(?:minecraft:)?healing\b/.test(metaText)) return { kind: 'healing', isSplash };
  if (/\b(?:minecraft:)?(?:strong_|long_)?swiftness\b/.test(metaText)) return { kind: 'swiftness', isSplash };
  if (/\b(?:minecraft:)?(?:strong_|long_)?strength\b/.test(metaText)) return { kind: 'strength', isSplash };
  if (/\b(?:minecraft:)?(?:strong_|long_)?regeneration\b/.test(metaText)) return { kind: 'regeneration', isSplash };
  return null;
}

function getPotionKind(item) {
  return getPotionInfo(item)?.kind || null;
}

function isCrossbowCharged(item) {
  if (!item || item.name !== 'crossbow') return false;
  try {
    if (Array.isArray(item.components)) {
      const c = item.components.find((x) => x?.type === 'charged_projectiles');
      if (c && Array.isArray(c.data) && c.data.length > 0) return true;
      if (c && c.data && !Array.isArray(c.data)) {
        const s = safeJson(c.data).toLowerCase();
        return s.includes('arrow') || s.includes('firework');
      }
    }
    if (item.nbt) {
      const flat = simplifyNbt(item.nbt);
      if (flat?.Charged === 1 || flat?.Charged === true) return true;
      if (Array.isArray(flat?.ChargedProjectiles) && flat.ChargedProjectiles.length > 0) return true;
    }
  } catch {}
  return false;
}

function hasBotEffect(effectName) {
  if (!bot?.entity?.effects) return false;
  const effByName = bot.registry?.effectsByName?.[effectName];
  if (!effByName) return false;
  return Boolean(bot.entity.effects[effByName.id]);
}

function getBotEffectLevel(effectName) {
  if (!bot?.entity?.effects) return 0;
  const effByName = bot.registry?.effectsByName?.[effectName];
  if (!effByName) return 0;
  const active = bot.entity.effects[effByName.id];
  return active ? Number(active.amplifier ?? 0) + 1 : 0;
}

const DEBUFF_NAMES = [
  'poison',
  'wither',
  'weakness',
  'slowness',
  'mining_fatigue',
  'blindness',
  'darkness',
  'nausea',
];

function getActiveDebuffs() {
  if (!bot?.entity?.effects) return [];
  const active = [];
  for (const name of DEBUFF_NAMES) {
    if (hasBotEffect(name)) active.push(name);
  }
  return active;
}

function isDimensionDry() {
  const dim = String(bot?.game?.dimension || '').toLowerCase();
  return dim === 'the_nether' || dim === 'minecraft:the_nether';
}

function getBlockProps(block) {
  if (!block) return {};
  try {
    if (typeof block.getProperties === 'function') return block.getProperties() || {};
    return block._properties || {};
  } catch {
    return {};
  }
}

// ---------------- Auto-Armor (keeps helmet slot reserved for player_head) ----------------
const ARMOR_SLOTS = [
  { slotIndex: 6, dest: 'torso', suffix: '_chestplate' },
  { slotIndex: 7, dest: 'legs', suffix: '_leggings' },
  { slotIndex: 8, dest: 'feet', suffix: '_boots' },
];

const ARMOR_TIER_SCORE = {
  netherite: 600,
  diamond: 500,
  iron: 400,
  chainmail: 300,
  golden: 200,
  leather: 100,
};

function getArmorScore(item, suffix) {
  if (!item || !item.name || !item.name.endsWith(suffix)) return 0;
  const tier = item.name.slice(0, -suffix.length);
  let score = ARMOR_TIER_SCORE[tier] || 50;

  const ench = parseItemEnchants(item);
  if (ench.protection) score += ench.protection * 18;
  if (ench.blast_protection) {
    const blastWeight = combatSawExplosives
      ? suffix === '_leggings'
        ? 22
        : 16
      : suffix === '_leggings'
        ? 14
        : 8;
    score += ench.blast_protection * blastWeight;
  }
  if (ench.fire_protection) score += ench.fire_protection * 5;
  if (ench.projectile_protection) score += ench.projectile_protection * 5;
  if (ench.feather_falling) score += ench.feather_falling * 5;
  if (ench.thorns) score += ench.thorns * 3;
  if (ench.unbreaking) score += ench.unbreaking * 3;
  if (ench.mending) score += 5;
  return score;
}

async function equipBestArmor({ allowInCombat = false, emptyOnly = false } = {}) {
  if (!bot || isEating || isEquippingArmor || combatEquipBusy || combatUsingUtility) return [];
  if (isFighting && !allowInCombat) return [];
  isEquippingArmor = true;
  combatEquipBusy = true;
  const equippedNow = [];

  try {
    for (const { slotIndex, dest, suffix } of ARMOR_SLOTS) {
      if (!bot) break;
      const current = bot.inventory.slots[slotIndex];
      if (emptyOnly && current) continue;
      const currentScore = getArmorScore(current, suffix);

      const candidates = bot.inventory
        .items()
        .filter((i) => i.name.endsWith(suffix))
        .sort((a, b) => getArmorScore(b, suffix) - getArmorScore(a, suffix));

      const best = candidates[0];
      if (!best || getArmorScore(best, suffix) <= currentScore) continue;

      try {
        await bot.equip(best, dest);
        equippedNow.push(best.name);
        console.log(`[ARMOR] Equipped ${best.name} (${dest}).`);
        await randDelay(110, 210);
      } catch (err) {
        console.log(`[ARMOR] Could not equip ${best.name}:`, err.message);
      }
    }
  } finally {
    combatEquipBusy = false;
    isEquippingArmor = false;
  }
  return equippedNow;
}

// ---------------- Inventory Helpers & Auto-Eat ----------------
const BANNED_FOODS = new Set([
  'rotten_flesh',
  'spider_eye',
  'poisonous_potato',
  'pufferfish',
  'chorus_fruit',
]);

const SCAFFOLD_BLOCK_NAMES = [
  'dirt',
  'coarse_dirt',
  'cobblestone',
  'cobbled_deepslate',
  'netherrack',
  'stone',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'deepslate',
  'sandstone',
  'red_sandstone',
  'oak_planks',
  'spruce_planks',
  'birch_planks',
  'jungle_planks',
  'acacia_planks',
  'dark_oak_planks',
  'mangrove_planks',
  'cherry_planks',
  'bamboo_planks',
  'grass_block',
  'oak_log',
  'spruce_log',
  'birch_log',
];
const SCAFFOLD_BLOCK_SET = new Set(SCAFFOLD_BLOCK_NAMES);

const PROTECTED_PILLAR_BLOCKS = new Set([
  'bedrock',
  'obsidian',
  'crying_obsidian',
  'reinforced_deepslate',
  'barrier',
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'spawner',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
]);

const GRAVITY_BLOCKS = new Set([
  'sand',
  'red_sand',
  'gravel',
  'white_concrete_powder',
  'orange_concrete_powder',
  'magenta_concrete_powder',
  'light_blue_concrete_powder',
  'yellow_concrete_powder',
  'lime_concrete_powder',
  'pink_concrete_powder',
  'gray_concrete_powder',
  'light_gray_concrete_powder',
  'cyan_concrete_powder',
  'purple_concrete_powder',
  'blue_concrete_powder',
  'brown_concrete_powder',
  'green_concrete_powder',
  'red_concrete_powder',
  'black_concrete_powder',
]);

const LAVA_REPLACEABLE_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'short_grass',
  'grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'snow',
  'fire',
  'soul_fire',
]);

function countItemInInvAndOffhand(name) {
  if (!bot) return 0;
  const items = bot.inventory.items();
  let total = 0;
  let sawOffhand = false;
  for (const item of items) {
    if (item.slot === 45) sawOffhand = true;
    if (item.name === name) total += item.count;
  }
  const off = bot.inventory.slots[45];
  if (!sawOffhand && off && off.name === name) {
    total += off.count;
  }
  return total;
}

function countPotions(kind) {
  if (!bot) return 0;
  return bot.inventory.items().filter((i) => getPotionKind(i) === kind).reduce((s, i) => s + i.count, 0);
}

function findPotion(kind, preferSplash = true) {
  if (!bot) return null;
  const matches = bot.inventory.items().filter((i) => {
    const info = getPotionInfo(i);
    return info && info.kind === kind;
  });
  if (!matches.length) return null;
  if (preferSplash) {
    return matches.find((i) => i.name === 'splash_potion') || matches[0];
  }
  return matches.find((i) => i.name === 'potion') || matches[0];
}

function findBlastShieldBlockItem() {
  if (!bot) return null;
  const items = bot.inventory.items();
  return (
    items.find((i) => i.name === 'obsidian' && i.count > 0) ||
    items.find((i) => i.name === 'crying_obsidian' && i.count > 0) ||
    findScaffoldBlockItem()
  );
}

function findScaffoldBlockItem() {
  if (!bot) return null;
  const items = bot.inventory.items();
  for (const name of SCAFFOLD_BLOCK_NAMES) {
    const found = items.find((i) => i.name === name && i.count > 0);
    if (found) return found;
  }
  return null;
}

function countScaffoldBlocks() {
  if (!bot) return 0;
  return bot.inventory
    .items()
    .filter((i) => SCAFFOLD_BLOCK_SET.has(i.name))
    .reduce((sum, i) => sum + i.count, 0);
}

function hasAnyGapple() {
  if (!bot) return false;
  return bot.inventory
    .items()
    .some((i) => i.name === 'golden_apple' || i.name === 'enchanted_golden_apple');
}

function hasAnyEdibleFood() {
  if (!bot) return false;
  const foods = bot.registry.foodsByName;
  return bot.inventory.items().some((i) => foods[i.name] && !BANNED_FOODS.has(i.name));
}

function hasAnyArrow() {
  if (!bot) return false;
  return bot.inventory
    .items()
    .some((i) => i.name === 'arrow' || i.name === 'spectral_arrow' || i.name === 'tipped_arrow');
}

function hasAnyProjectile() {
  if (!bot) return false;
  return hasAnyArrow() || bot.inventory.items().some((i) => i.name === 'firework_rocket');
}

function isClearableObstacle(block) {
  if (!block || !block.name) return false;
  const n = block.name;
  return (
    n.endsWith('_leaves') ||
    n === 'vine' ||
    n === 'cobweb' ||
    n === 'sweet_berry_bush' ||
    n === 'bamboo' ||
    n === 'azalea' ||
    n === 'flowering_azalea' ||
    n === 'weeping_vines' ||
    n === 'twisting_vines' ||
    n === 'glow_lichen'
  );
}

function isSolidObstacle(block) {
  if (!block) return false;
  return block.boundingBox === 'block';
}

function isFireBlock(block) {
  return Boolean(block && (block.name === 'fire' || block.name === 'soul_fire'));
}

function isLavaBlock(block) {
  return Boolean(block && (block.name === 'lava' || block.name === 'flowing_lava'));
}

function isWaterBlock(block) {
  return Boolean(block && (block.name === 'water' || block.name === 'flowing_water'));
}

function isNearPlacedLava(pos) {
  if (!combatLavaPlacedPos || !pos) return false;
  const dx = pos.x - (combatLavaPlacedPos.x + 0.5);
  const dz = pos.z - (combatLavaPlacedPos.z + 0.5);
  const dy = Math.abs(pos.y - combatLavaPlacedPos.y);
  return Math.hypot(dx, dz) <= 1.35 && dy <= 1.25;
}

function getFeetHazards(botPos) {
  if (!bot) return { footBlock: null, torsoBlock: null, inCobweb: false, inLava: false, inFire: false, isBurning: false };
  const feet = botPos.floored();
  const footBlock = bot.blockAt(feet);
  const torsoBlock = bot.blockAt(feet.offset(0, 1, 0));
  const inCobweb = footBlock?.name === 'cobweb' || torsoBlock?.name === 'cobweb';
  const inLava = Boolean(bot.entity?.isInLava) || isLavaBlock(footBlock) || isLavaBlock(torsoBlock);
  const inFire = isFireBlock(footBlock) || isFireBlock(torsoBlock);
  const metaBurning =
    typeof bot.entity?.metadata?.[0] === 'number' && (bot.entity.metadata[0] & 0x01) !== 0;
  const isBurning = Boolean(metaBurning || inFire || inLava);
  return { footBlock, torsoBlock, inCobweb, inLava, inFire, isBurning };
}

function isTargetBurningOrInFluid(target) {
  if (!bot || !target) return true;
  const metaBurning =
    typeof target.metadata?.[0] === 'number' && (target.metadata[0] & 0x01) !== 0;
  if (metaBurning) return true;
  const feet = target.position.floored();
  const footBlk = bot.blockAt(feet);
  const torsoBlk = bot.blockAt(feet.offset(0, 1, 0));
  return isLavaBlock(footBlk) || isLavaBlock(torsoBlk) || isWaterBlock(footBlk) || isWaterBlock(torsoBlk);
}

function findBlastThreat(botPos) {
  if (!bot) return null;
  let closest = null;

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity.name !== 'end_crystal') continue;
    const dist = botPos.distanceTo(entity.position);
    if (dist <= 6.2 && (!closest || dist < closest.dist)) {
      closest = { type: 'crystal', pos: entity.position.clone(), dist };
    }
  }

  const now = Date.now();
  if (!isDimensionDry() && now - combatLastBlastScanAt >= 250) {
    combatLastBlastScanAt = now;
    combatCachedBlastThreat = null;
    const anchorId = bot.registry?.blocksByName?.respawn_anchor?.id;
    if (anchorId) {
      const positions = bot.findBlocks({ matching: anchorId, maxDistance: 6, count: 4 });
      for (const pos of positions) {
        const blk = bot.blockAt(pos);
        if (!blk) continue;
        const props = getBlockProps(blk);
        const charges = Number(props.charges ?? 0);
        if (charges >= 1) {
          const center = pos.offset(0.5, 0.5, 0.5);
          const dist = botPos.distanceTo(center);
          if (!combatCachedBlastThreat || dist < combatCachedBlastThreat.dist) {
            combatCachedBlastThreat = { type: 'anchor', pos: center, dist, charges };
          }
        }
      }
    }
  }

  if (combatCachedBlastThreat && combatCachedBlastThreat.dist <= 6.2) {
    if (!closest || combatCachedBlastThreat.dist < closest.dist) {
      closest = combatCachedBlastThreat;
    }
  }

  return closest;
}

function configureMovementsForCombat(movements, safeOnSkyBase) {
  if (!movements || !bot) return;
  const byName = bot.registry.blocksByName;
  movements.scaffoldingBlocks = SCAFFOLD_BLOCK_NAMES.map((n) => byName[n]?.id).filter(Boolean);
  const allowMods = !safeOnSkyBase && !manualDigOff;
  movements.canDig = allowMods;
  movements.allowParkour = allowMods;
  movements.allow1by1towers = allowMods;
  movements.allowFreeMotion = false;
  movements.maxDropDown = safeOnSkyBase ? 2 : 4;
}

async function eatBestItem(preferGapple = false, saveGodApple = false) {
  if (!bot || isEating || combatEquipBusy || combatUsingUtility || !bot.entity || bot.isSleeping) return false;

  const inv = bot.inventory.items();
  let chosen = null;
  if (preferGapple) {
    chosen = saveGodApple
      ? inv.find((i) => i.name === 'golden_apple') ||
        inv.find((i) => i.name === 'enchanted_golden_apple') ||
        null
      : inv.find((i) => i.name === 'enchanted_golden_apple') ||
        inv.find((i) => i.name === 'golden_apple') ||
        null;
  }
  if (!chosen) {
    const foods = bot.registry.foodsByName;
    const candidates = inv
      .filter((i) => foods[i.name] && !BANNED_FOODS.has(i.name))
      .sort((a, b) => (foods[b.name]?.foodPoints || 0) - (foods[a.name]?.foodPoints || 0));
    chosen = candidates[0] || null;
  }
  if (!chosen) return false;

  const prevSlot = bot.quickBarSlot;
  isEating = true;
  combatEquipBusy = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(chosen, 'hand');
    await bot.consume();
    console.log(`[EAT] Ate ${chosen.name} (food=${bot.food}, hp=${bot.health})`);
    combatNextAttackAt = Math.max(combatNextAttackAt, Date.now() + Math.floor(rand(110, 190)));
    return true;
  } catch (err) {
    console.log('[EAT] Consume interrupted:', err.message);
    return false;
  } finally {
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
    isEating = false;
    if (bot) {
      try { bot.setQuickBarSlot(prevSlot); } catch {}
    }
  }
}

async function drinkUtilityItem(item, label) {
  if (!bot || !item || isEating || combatEquipBusy || combatUsingUtility || !bot.entity) return false;
  const mySession = combatSessionId;
  const prevSlot = bot.quickBarSlot;
  isEating = true;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(item, 'hand');
    if (!bot?.entity || (isFighting && mySession !== combatSessionId)) return false;
    await bot.consume();
    console.log(`[COMBAT] Drank ${label}.`);
    if (label === 'milk_bucket') {
      combatBuffedThisFight = false;
      combatLastBuffPotAt = Date.now() + 300;
    }
    combatNextAttackAt = Math.max(combatNextAttackAt, Date.now() + Math.floor(rand(110, 180)));
    return true;
  } catch (err) {
    console.log(`[COMBAT] Drinking ${label} interrupted:`, err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
    isEating = false;
    if (bot) {
      try { bot.setQuickBarSlot(prevSlot); } catch {}
    }
  }
}

async function checkAutoEat() {
  if (!bot || !authDone || isEating || combatEquipBusy || combatUsingUtility || !bot.entity || bot.isSleeping) return;
  if (isFighting) {
    if (pvpMode === 'technoblade') return;
    if (bot.health <= 12 && Date.now() - combatLastHealAttempt > 4500) {
      combatLastHealAttempt = Date.now();
      if (hasAnyGapple()) {
        await eatBestItem(true, bot.health > 10);
      } else if (bot.food <= 14) {
        await eatBestItem(false);
      }
    }
    return;
  }
  if (bot.food >= 16 && bot.health >= 14) return;
  await eatBestItem(false);
}

// ---------------- Smooth Human-Like Rotation Helpers ----------------
function smoothLookAngles(desiredYaw, desiredPitch, maxStepDeg, gainOverride = null) {
  if (!bot?.entity) return 180;
  const clampedPitch = Math.max(-Math.PI / 2 + 0.02, Math.min(Math.PI / 2 - 0.02, desiredPitch));
  const dYaw = wrapAngle(desiredYaw - bot.entity.yaw);
  const dPitch = clampedPitch - bot.entity.pitch;

  if (Math.abs(dYaw) < 0.012 && Math.abs(dPitch) < 0.012) {
    return (Math.hypot(dYaw, dPitch) * 180) / Math.PI;
  }

  const maxStepRad = (maxStepDeg * Math.PI) / 180;
  const gain = gainOverride !== null ? gainOverride : getPvpProfile().turnGain;
  const stepYaw = Math.max(-maxStepRad, Math.min(maxStepRad, dYaw * gain));
  const stepPitch = Math.max(-maxStepRad * 0.85, Math.min(maxStepRad * 0.85, dPitch * gain));

  const nextYaw = bot.entity.yaw + stepYaw;
  const nextPitch = Math.max(-Math.PI / 2 + 0.02, Math.min(Math.PI / 2 - 0.02, bot.entity.pitch + stepPitch));
  bot.look(nextYaw, nextPitch, true).catch(() => {});

  return (Math.hypot(dYaw - stepYaw, dPitch - stepPitch) * 180) / Math.PI;
}

function smoothLookToward(targetPos, maxStepDeg, gainOverride = null) {
  if (!bot?.entity) return 180;
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const dx = targetPos.x - eye.x;
  const dy = targetPos.y - eye.y;
  const dz = targetPos.z - eye.z;
  const horiz = Math.hypot(dx, dz);
  return smoothLookAngles(Math.atan2(-dx, -dz), Math.atan2(dy, horiz), maxStepDeg, gainOverride);
}

async function smoothAimAtAngles(desiredYaw, desiredPitch, mySession, maxWaitMs = 450, toleranceDeg = 9) {
  const deadline = Date.now() + maxWaitMs;
  const profile = getPvpProfile();
  while (Date.now() < deadline) {
    if (!bot?.entity || !isFighting || mySession !== combatSessionId) return false;
    const errDeg = smoothLookAngles(desiredYaw, desiredPitch, profile.maxTurnDeg + 2, 0.5);
    if (errDeg <= toleranceDeg) return true;
    await sleep(45);
  }
  return Boolean(bot?.entity && isFighting && mySession === combatSessionId);
}

async function smoothAimAtPoint(targetPos, mySession, maxWaitMs = 420, toleranceDeg = 9) {
  if (!bot?.entity) return false;
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const dx = targetPos.x - eye.x;
  const dy = targetPos.y - eye.y;
  const dz = targetPos.z - eye.z;
  const horiz = Math.hypot(dx, dz);
  return smoothAimAtAngles(Math.atan2(-dx, -dz), Math.atan2(dy, horiz), mySession, maxWaitMs, toleranceDeg);
}

// ---------------- Pro Combat Utilities (Water, Offensive Lava, Blast Shield, Cobweb, Potions, Pearls, Bow, Pillar/Tree) ----------------
async function placeWaterAtFeet(reason, holdMs = 1000) {
  if (!bot?.entity || isDimensionDry() || combatEquipBusy || combatUsingUtility || isEating) return false;
  const waterBucket = bot.inventory.items().find((i) => i.name === 'water_bucket');
  if (!waterBucket) return false;

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  combatLastWaterAt = Date.now();
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(waterBucket, 'hand');
    const aimed = await smoothAimAtAngles(bot.entity.yaw, -1.48, mySession, 420, 12);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    const placedPos = bot.entity.position.floored().clone();
    bot.activateItem();
    combatWaterPlacedPos = placedPos;
    combatWaterPickUpAt = Date.now() + holdMs;
    await sleep(110);
    console.log(`[COMBAT] Placed water at feet (${reason}).`);
    return true;
  } catch (err) {
    console.log(`[COMBAT] Water bucket failed (${reason}):`, err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function pickupPlacedWater() {
  if (!bot?.entity || !combatWaterPlacedPos || combatEquipBusy || combatUsingUtility || isEating) return false;
  const waterPos = combatWaterPlacedPos;
  const dist = bot.entity.position.distanceTo(waterPos.offset(0.5, 0.5, 0.5));
  if (dist > 4.6) {
    combatWaterPlacedPos = null;
    return false;
  }

  const blk = bot.blockAt(waterPos);
  const props = getBlockProps(blk);
  if (!blk || blk.name !== 'water' || (props.level !== undefined && Number(props.level) !== 0)) {
    combatWaterPlacedPos = null;
    return false;
  }

  const emptyBucket = bot.inventory.items().find((i) => i.name === 'bucket');
  if (!emptyBucket) {
    combatWaterPlacedPos = null;
    return false;
  }

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(emptyBucket, 'hand');
    const aimed = await smoothAimAtPoint(waterPos.offset(0.5, 0.5, 0.5), mySession, 400, 12);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    bot.activateItem();
    combatWaterPlacedPos = null;
    await sleep(85);
    console.log('[COMBAT] Picked up water bucket after clearing hazard.');
    return true;
  } catch {
    combatWaterPlacedPos = null;
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function placeLavaAtTarget(target) {
  if (!bot?.entity || !target?.isValid || target.type !== 'player') return false;
  if (combatEquipBusy || combatUsingUtility || isEating) return false;
  const lavaBucket = bot.inventory.items().find((i) => i.name === 'lava_bucket');
  if (!lavaBucket) return false;

  const targetFeet = target.position.floored();
  const feetBlk = bot.blockAt(targetFeet);
  const groundPos = targetFeet.offset(0, -1, 0);
  const groundBlk = bot.blockAt(groundPos);
  if (!feetBlk || !LAVA_REPLACEABLE_BLOCKS.has(feetBlk.name)) return false;
  if (!groundBlk || groundBlk.boundingBox !== 'block') return false;

  const activeBot = bot;
  const mySession = combatSessionId;
  const hasFireRes = hasBotEffect('fire_resistance');
  const aimTop = groundPos.offset(0.5, 1.0, 0.5);
  const eyePos = activeBot.entity.position.offset(0, 1.62, 0);

  if (eyePos.distanceTo(aimTop) > 4.35) return false;
  if (!hasFireRes && activeBot.entity.position.distanceTo(targetFeet.offset(0.5, 0, 0.5)) < 2.15) return false;
  if (!hasLineOfSight(eyePos, targetFeet.offset(0.5, 0.15, 0.5))) return false;

  combatEquipBusy = true;
  combatUsingUtility = true;
  combatLastLavaAt = Date.now();
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { activeBot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }

  let onBlockUpdate = null;
  let confirmTimer = null;
  try {
    await activeBot.equip(lavaBucket, 'hand');
    const aimed = await smoothAimAtPoint(aimTop, mySession, 420, 10);
    if (!aimed || bot !== activeBot || !activeBot.entity || !target.isValid || mySession !== combatSessionId) {
      return false;
    }

    // Abort if target ran away or bot got pushed right onto the lava spot while aiming
    const feetCenter = targetFeet.offset(0.5, 0, 0.5);
    if (target.position.distanceTo(feetCenter) > 1.65) return false;
    if (!hasBotEffect('fire_resistance') && activeBot.entity.position.distanceTo(feetCenter) < 2.0) return false;
    const nowFeetBlk = activeBot.blockAt(targetFeet);
    if (!nowFeetBlk || !LAVA_REPLACEABLE_BLOCKS.has(nowFeetBlk.name)) return false;

    const confirmed = new Promise((resolve) => {
      onBlockUpdate = (_, newBlock) => {
        if (newBlock?.position?.equals(targetFeet) && isLavaBlock(newBlock)) {
          resolve(true);
        }
      };
      activeBot.on('blockUpdate', onBlockUpdate);
      confirmTimer = setTimeout(() => resolve(false), 380);
    });

    activeBot.activateItem();
    const placedOk = (await confirmed) || isLavaBlock(activeBot.blockAt(targetFeet));
    if (placedOk) {
      const holdMs = isDimensionDry() ? Math.floor(rand(750, 1050)) : Math.floor(rand(1150, 1550));
      combatLavaPlacedPos = targetFeet.clone();
      combatLavaPickUpAt = Date.now() + holdMs;
      console.log(`[COMBAT] Placed lava under ${target.username} (pickup in ${holdMs}ms).`);
      return true;
    }
    return false;
  } catch (err) {
    console.log('[COMBAT] Lava bucket failed:', err.message);
    return false;
  } finally {
    if (confirmTimer) clearTimeout(confirmTimer);
    if (onBlockUpdate) activeBot.removeListener('blockUpdate', onBlockUpdate);
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function pickupPlacedLava() {
  if (!bot?.entity || !combatLavaPlacedPos || combatEquipBusy || combatUsingUtility || isEating) return false;
  const lavaPos = combatLavaPlacedPos;
  const dist = bot.entity.position.distanceTo(lavaPos.offset(0.5, 0.5, 0.5));
  if (Date.now() > combatLavaPickUpAt + 4500 || dist > 5.5) {
    combatLavaPlacedPos = null;
    return false;
  }
  if (dist > 4.5) return false;

  const blk = bot.blockAt(lavaPos);
  const props = getBlockProps(blk);
  if (!blk || blk.name !== 'lava' || (props.level !== undefined && Number(props.level) !== 0)) {
    combatLavaPlacedPos = null;
    return false;
  }

  const emptyBucket = bot.inventory.items().find((i) => i.name === 'bucket');
  if (!emptyBucket) {
    combatLavaPlacedPos = null;
    return false;
  }

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(emptyBucket, 'hand');
    const aimed = await smoothAimAtPoint(lavaPos.offset(0.5, 0.5, 0.5), mySession, 400, 12);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    bot.activateItem();
    combatLavaPlacedPos = null;
    await sleep(90);
    console.log('[COMBAT] Picked up lava bucket.');
    return true;
  } catch {
    combatLavaPlacedPos = null;
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function clearCobwebAtFeet(webBlock) {
  if (!bot?.entity || !webBlock || combatEquipBusy || combatUsingUtility || isEating) return false;
  if (!bot.canDigBlock(webBlock)) return false;

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  combatLastWebBreakAt = Date.now();
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    const shears = bot.inventory.items().find((i) => i.name === 'shears');
    const sword = getBestWeapon(SWORD_TIERS);
    const toolItem = shears || sword;
    if (toolItem && bot.heldItem?.name !== toolItem.name) {
      await bot.equip(toolItem, 'hand');
    }
    const aimed = await smoothAimAtPoint(webBlock.position.offset(0.5, 0.5, 0.5), mySession, 400, 14);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    await bot.dig(webBlock, 'ignore');
    console.log(`[COMBAT] Cut cobweb at (${webBlock.position.x}, ${webBlock.position.y}, ${webBlock.position.z}).`);
    return true;
  } catch (err) {
    console.log('[COMBAT] Cobweb clear skipped:', err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function placeShieldBlockBetween(threatPos) {
  if (!bot?.entity || combatEquipBusy || combatUsingUtility || isEating) return false;
  const blockItem = findBlastShieldBlockItem();
  if (!blockItem) return false;

  const feet = bot.entity.position.floored();
  const eyePos = bot.entity.position.offset(0, 1.62, 0);
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const candidates = [];
  for (const [dx, dz] of dirs) {
    const spot = feet.offset(dx, 0, dz);
    const cur = bot.blockAt(spot);
    if (!cur || (cur.name !== 'air' && cur.name !== 'cave_air' && cur.name !== 'short_grass' && !isFireBlock(cur))) {
      continue;
    }
    const distToThreat = spot.offset(0.5, 0.5, 0.5).distanceTo(threatPos);
    candidates.push({ spot, distToThreat });
  }
  candidates.sort((a, b) => a.distToThreat - b.distToThreat);
  const picked = candidates[0];
  if (!picked) return false;

  const supportOffsets = [
    [0, -1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  let support = null;
  let faceVec = null;
  for (const [ox, oy, oz] of supportOffsets) {
    const sPos = picked.spot.offset(ox, oy, oz);
    if (sPos.equals(feet) || sPos.equals(feet.offset(0, 1, 0))) continue;
    const sBlk = bot.blockAt(sPos);
    if (sBlk && sBlk.boundingBox === 'block') {
      const center = sPos.offset(0.5, 0.5, 0.5);
      if (eyePos.distanceTo(center) <= 4.3) {
        support = sBlk;
        faceVec = picked.spot.minus(sPos);
        break;
      }
    }
  }
  if (!support || !faceVec) return false;

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  combatLastBlastBlockAt = Date.now();
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(blockItem, 'hand');
    const faceTarget = support.position.offset(0.5 + faceVec.x * 0.5, 0.5 + faceVec.y * 0.5, 0.5 + faceVec.z * 0.5);
    const aimed = await smoothAimAtPoint(faceTarget, mySession, 400, 15);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    await bot.placeBlock(support, faceVec);
    console.log(`[COMBAT] Placed blast cover (${blockItem.name}) between feet and explosive.`);
    return true;
  } catch (err) {
    console.log('[COMBAT] Blast cover place failed:', err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function throwSplashPotionAtFeet(potionItem, label) {
  if (!bot?.entity || !potionItem || combatEquipBusy || combatUsingUtility || isEating) return false;
  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(potionItem, 'hand');
    const aimed = await smoothAimAtAngles(bot.entity.yaw, -1.48, mySession, 460, 11);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    bot.activateItem();
    await sleep(110);
    console.log(`[COMBAT] Splashed ${label} potion at feet.`);
    return true;
  } catch (err) {
    console.log(`[COMBAT] Splash ${label} failed:`, err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function usePotionItem(potionItem, label) {
  if (!potionItem) return false;
  if (potionItem.name === 'splash_potion') {
    return throwSplashPotionAtFeet(potionItem, label);
  }
  return drinkUtilityItem(potionItem, `${label} potion`);
}

async function throwEnderPearlToward(destPos) {
  if (!bot?.entity || combatEquipBusy || combatUsingUtility || isEating) return false;
  const pearl = bot.inventory.items().find((i) => i.name === 'ender_pearl');
  if (!pearl) return false;

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const dx = destPos.x - eye.x;
    const dy = destPos.y + 0.9 - eye.y;
    const dz = destPos.z - eye.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 1.5 && dy < 3.5) return false;

    const totalDist = Math.hypot(horiz, Math.max(0, dy));
    const tTicks = totalDist / 1.48;
    const pitch = Math.max(-0.25, Math.min(1.42, Math.atan2(dy + 0.5 * 0.03 * tTicks * tTicks, Math.max(0.4, horiz))));
    const yaw = Math.atan2(-dx, -dz);

    await bot.equip(pearl, 'hand');
    const aimed = await smoothAimAtAngles(yaw, pitch, mySession, 480, 9);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;
    bot.activateItem();
    combatLastPearlAt = Date.now();
    await sleep(90);
    console.log(`[COMBAT] Threw Ender Pearl (horiz=${horiz.toFixed(1)}, dy=${dy.toFixed(1)}).`);
    return true;
  } catch (err) {
    console.log('[COMBAT] Pearl throw failed:', err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

function getProjectileAimAngles(eyePos, target, speedPerTick, gravityPerTick) {
  const dx0 = target.position.x - eyePos.x;
  const dy0 = target.position.y + (target.height || 1.8) * 0.62 - eyePos.y;
  const dz0 = target.position.z - eyePos.z;
  const approxDist = Math.hypot(dx0, dy0, dz0);
  const tTicks = Math.max(1, approxDist / Math.max(0.8, speedPerTick * 0.88));

  const leadX = Math.max(-1.8, Math.min(1.8, (target.velocity?.x || 0) * tTicks * 0.5));
  const leadZ = Math.max(-1.8, Math.min(1.8, (target.velocity?.z || 0) * tTicks * 0.5));
  const dx = dx0 + leadX;
  const dz = dz0 + leadZ;
  const horiz = Math.max(0.25, Math.hypot(dx, dz));
  const pitch = Math.max(
    -Math.PI / 2 + 0.05,
    Math.min(Math.PI / 2 - 0.05, Math.atan2(dy0 + 0.5 * gravityPerTick * tTicks * tTicks, horiz))
  );
  return { yaw: Math.atan2(-dx, -dz), pitch, horiz, totalDist: approxDist };
}

async function fireChargedCrossbow(target) {
  if (!bot?.entity || !target?.isValid || combatEquipBusy || combatUsingUtility || isEating) return false;
  const crossbow = bot.inventory.items().find((i) => isCrossbowCharged(i));
  if (!crossbow) return false;

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatBowCharging = false;
  }
  try {
    await bot.equip(crossbow, 'hand');
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const { yaw, pitch, totalDist } = getProjectileAimAngles(eye, target, 3.15, 0.05);
    const aimed = await smoothAimAtAngles(yaw, pitch, mySession, 460, 7);
    if (!aimed || !bot?.entity || !target.isValid || mySession !== combatSessionId) return false;
    bot.activateItem();
    combatLastCrossbowAt = Date.now();
    await sleep(80);
    console.log(`[COMBAT] Fired charged crossbow (${totalDist.toFixed(1)} blocks).`);
    return true;
  } catch {
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function digSingleBlockSmooth(block, useBestTool = true) {
  if (!bot?.entity || !block || combatEquipBusy || combatUsingUtility || isEating) return false;
  if (!bot.canDigBlock(block)) return false;

  const mySession = combatSessionId;
  combatEquipBusy = true;
  combatUsingUtility = true;
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }
  try {
    if (useBestTool && bot.tool?.equipForBlock) {
      try {
        await bot.tool.equipForBlock(block, { requireHarvest: false });
      } catch {}
    }
    if (!bot?.entity || mySession !== combatSessionId) return false;
    if (bot.digTime(block) > 2200) return false;

    const center = block.position.offset(0.5, 0.5, 0.5);
    const aimed = await smoothAimAtPoint(center, mySession, 420, 12);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;

    setMoveControls(false, false, false, false, false, false);
    await bot.dig(block, 'ignore');
    console.log(`[COMBAT] Cleared block ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}).`);
    return true;
  } catch (err) {
    console.log('[COMBAT] Dig skipped:', err.message);
    return false;
  } finally {
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

async function pillarUpOneBlock() {
  if (!bot?.entity || combatEquipBusy || combatUsingUtility || isEating) return false;
  const blockItem = findScaffoldBlockItem();
  if (!blockItem) return false;

  const mySession = combatSessionId;
  const startPos = bot.entity.position.clone();
  const blockBelowPos = startPos.floored().offset(0, -1, 0);
  const blockBelow = bot.blockAt(blockBelowPos);
  if (!blockBelow || blockBelow.boundingBox !== 'block') return false;

  const headBlock = bot.blockAt(startPos.floored().offset(0, 2, 0));
  if (headBlock && headBlock.boundingBox === 'block') {
    if (isClearableObstacle(headBlock) && bot.canDigBlock(headBlock)) {
      return digSingleBlockSmooth(headBlock, false);
    }
    return false;
  }

  combatEquipBusy = true;
  combatUsingUtility = true;
  combatLastPillarAttemptAt = Date.now();
  if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
    combatCrossbowCharging = false;
    combatBowCharging = false;
  }

  try {
    await bot.equip(blockItem, 'hand');
    const lookPos = blockBelow.position.offset(0.5, 1.0, 0.5);
    const aimed = await smoothAimAtPoint(lookPos, mySession, 420, 14);
    if (!aimed || !bot?.entity || mySession !== combatSessionId) return false;

    const startY = bot.entity.position.y;
    setMoveControls(false, false, false, false, true, false);

    let placed = false;
    const jumpDeadline = Date.now() + 420;
    while (Date.now() < jumpDeadline) {
      if (!bot?.entity || mySession !== combatSessionId) break;
      if (bot.entity.position.y >= startY + 1.06) {
        const upVec = startPos.offset(0, 1, 0).minus(startPos);
        await bot.placeBlock(blockBelow, upVec);
        placed = true;
        break;
      }
      await sleep(20);
    }

    setMoveControls(false, false, false, false, false, false);
    if (placed) {
      combatPillarFailCount = 0;
      await sleep(100);
      console.log(`[COMBAT] Pillared up with ${blockItem.name} (y=${bot?.entity?.position?.y?.toFixed(1)}).`);
      return true;
    }

    combatPillarFailCount += 1;
    if (combatPillarFailCount >= 3) {
      combatPillarBackoffUntil = Date.now() + 2600;
      combatPillarFailCount = 0;
    }
    return false;
  } catch (err) {
    combatPillarFailCount += 1;
    if (combatPillarFailCount >= 3) {
      combatPillarBackoffUntil = Date.now() + 2600;
      combatPillarFailCount = 0;
    }
    console.log('[COMBAT] Pillar place failed:', err.message);
    return false;
  } finally {
    if (bot) setMoveControls(false, false, false, false, false, false);
    combatUsingUtility = false;
    combatEquipBusy = false;
    combatLastWeaponCheck = 0;
  }
}

function findPillarBlockToBreak(target, botPos, eyePos) {
  if (!bot) return null;
  const tx = Math.floor(target.position.x);
  const ty = Math.floor(target.position.y);
  const tz = Math.floor(target.position.z);

  const underFeet = bot.blockAt(target.position.floored().offset(0, -1, 0));
  if (
    underFeet &&
    underFeet.boundingBox === 'block' &&
    !PROTECTED_PILLAR_BLOCKS.has(underFeet.name) &&
    bot.canDigBlock(underFeet)
  ) {
    const center = underFeet.position.offset(0.5, 0.5, 0.5);
    if (eyePos.distanceTo(center) <= 4.3 && bot.digTime(underFeet) <= 1800) {
      return underFeet;
    }
  }

  for (let y = Math.floor(botPos.y); y < ty && y <= Math.floor(botPos.y) + 3; y++) {
    const probePos = botPos.floored();
    const b = bot.blockAt(probePos.offset(tx - probePos.x, y - probePos.y, tz - probePos.z));
    if (b && GRAVITY_BLOCKS.has(b.name) && bot.canDigBlock(b)) {
      const center = b.position.offset(0.5, 0.5, 0.5);
      if (eyePos.distanceTo(center) <= 4.3) return b;
    }
  }

  return null;
}

function findObstacleAhead(botPos, targetPos) {
  if (!bot) return null;
  const dx = targetPos.x - botPos.x;
  const dz = targetPos.z - botPos.z;
  const h = Math.hypot(dx, dz);
  if (h < 0.8) return null;
  const ux = dx / h;
  const uz = dz / h;

  for (const step of [0.85, 1.35]) {
    const base = botPos.offset(ux * step, 0, uz * step).floored();
    const foot = bot.blockAt(base);
    const chest = bot.blockAt(base.offset(0, 1, 0));
    const headUp = bot.blockAt(botPos.floored().offset(0, 2, 0));

    if (isClearableObstacle(chest)) return { type: 'clearable', block: chest };
    if (isClearableObstacle(foot)) return { type: 'clearable', block: foot };
    if (isClearableObstacle(headUp) && bot.entity.isCollidedHorizontally) {
      return { type: 'clearable', block: headUp };
    }

    if (isSolidObstacle(chest)) {
      return { type: 'solid', block: chest };
    }
    if (isSolidObstacle(foot) && isSolidObstacle(headUp)) {
      return { type: 'solid', block: foot };
    }
  }
  return null;
}

function chooseClearDetourSide(botPos, targetPos) {
  if (!bot) return combatStrafeDir;
  const dx = targetPos.x - botPos.x;
  const dz = targetPos.z - botPos.z;
  const h = Math.hypot(dx, dz) || 1;
  const ux = dx / h;
  const uz = dz / h;
  const lx = uz;
  const lz = -ux;
  const rx = -uz;
  const rz = ux;

  let leftScore = 0;
  let rightScore = 0;
  for (const dist of [1.2, 2.2]) {
    const lFoot = bot.blockAt(botPos.offset(lx * dist, 0, lz * dist).floored());
    const lChest = bot.blockAt(botPos.offset(lx * dist, 1, lz * dist).floored());
    const rFoot = bot.blockAt(botPos.offset(rx * dist, 0, rz * dist).floored());
    const rChest = bot.blockAt(botPos.offset(rx * dist, 1, rz * dist).floored());
    if (!isSolidObstacle(lChest)) leftScore += 2;
    if (!isSolidObstacle(lFoot)) leftScore += 1;
    if (!isSolidObstacle(rChest)) rightScore += 2;
    if (!isSolidObstacle(rFoot)) rightScore += 1;
    if (hasFloorBelow(botPos.offset(lx * dist, 0, lz * dist))) leftScore += 1;
    if (hasFloorBelow(botPos.offset(rx * dist, 0, rz * dist))) rightScore += 1;
  }

  if (leftScore === rightScore) return Math.random() < 0.5 ? 'left' : 'right';
  return leftScore > rightScore ? 'left' : 'right';
}

function startLivePathFollow(target, onSkyBase) {
  if (!bot || !currentMovements) return;
  configureMovementsForCombat(currentMovements, onSkyBase);
  bot.pathfinder.setMovements(currentMovements);
  combatPathActive = true;
  combatPathStartedAt = Date.now();
  combatProgressPos = bot.entity.position.clone();
  combatProgressCheckAt = Date.now();
  try {
    bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
  } catch {
    combatPathActive = false;
  }
}

function stopLivePathFollow() {
  if (!combatPathActive) return;
  combatPathActive = false;
  if (bot) {
    try { bot.pathfinder.setGoal(null); } catch {}
    bot.clearControlStates();
    resetMoveCache();
  }
}

// ---------------- Pro Combat Engine ----------------
const SWORD_TIERS = {
  netherite_sword: 800,
  diamond_sword: 700,
  iron_sword: 600,
  stone_sword: 500,
  golden_sword: 400,
  wooden_sword: 300,
};
const AXE_TIERS = {
  netherite_axe: 800,
  diamond_axe: 700,
  iron_axe: 600,
  stone_axe: 500,
  golden_axe: 400,
  wooden_axe: 300,
};
const HAZARD_BLOCKS = new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'magma_block',
  'cactus',
  'sweet_berry_bush',
  'powder_snow',
  'wither_rose',
]);

function getPvpProfile() {
  if (pvpMode === 'technoblade') {
    return {
      maxTurnDeg: 13.5,
      turnGain: 0.42,
      maxReach: 2.9,
      angleGateDeg: 22,
      maxChaseDist: 60,
      offhandCheckMs: Math.floor(rand(190, 290)),
      totemReactMinMs: 140,
      totemReactMaxMs: 250,
      weaponCheckMs: 120,
      strafeMinMs: 800,
      strafeMaxMs: 1800,
      aimDriftX: 0.055,
      aimDriftY: 0.065,
      aimDriftMsMin: 340,
      aimDriftMsMax: 680,
      losPathDelayMs: 900,
      sTapDist: 1.75,
      sprintResetMinMs: 45,
      sprintResetMaxMs: 72,
      shieldChance: 0.58,
      shieldMinCdMs: 260,
      shieldDropCdMs: 125,
      lavaCooldownMs: 6500,
      leadTicks: 1.5,
    };
  }
  if (pvpMode === 'aggressive') {
    return {
      maxTurnDeg: 11,
      turnGain: 0.34,
      maxReach: 2.87,
      angleGateDeg: 20,
      maxChaseDist: 35,
      offhandCheckMs: 600,
      totemReactMinMs: 220,
      totemReactMaxMs: 360,
      weaponCheckMs: 200,
      strafeMinMs: 1400,
      strafeMaxMs: 2800,
      aimDriftX: 0.08,
      aimDriftY: 0.1,
      aimDriftMsMin: 500,
      aimDriftMsMax: 950,
      losPathDelayMs: 1400,
      sTapDist: 1.6,
      sprintResetMinMs: 55,
      sprintResetMaxMs: 85,
      shieldChance: 0.3,
      shieldMinCdMs: 340,
      shieldDropCdMs: 165,
      lavaCooldownMs: 9000,
      leadTicks: 1.0,
    };
  }
  return {
    maxTurnDeg: 8,
    turnGain: 0.26,
    maxReach: 2.82,
    angleGateDeg: 16,
    maxChaseDist: 30,
    offhandCheckMs: 900,
    totemReactMinMs: 280,
    totemReactMaxMs: 460,
    weaponCheckMs: 260,
    strafeMinMs: 1600,
    strafeMaxMs: 3400,
    aimDriftX: 0.1,
    aimDriftY: 0.12,
    aimDriftMsMin: 550,
    aimDriftMsMax: 1100,
    losPathDelayMs: 1800,
    sTapDist: 1.55,
    sprintResetMinMs: 55,
    sprintResetMaxMs: 90,
    shieldChance: 0.25,
    shieldMinCdMs: 360,
    shieldDropCdMs: 180,
    lavaCooldownMs: 14000,
    leadTicks: 0.5,
  };
}

function getWeaponCooldownMs(item) {
  const name = item?.name || '';
  let baseSpeed = 4.0;
  if (name.endsWith('_sword')) baseSpeed = 1.6;
  else if (name === 'wooden_axe' || name === 'stone_axe' || name === 'copper_axe') baseSpeed = 0.8;
  else if (name === 'iron_axe') baseSpeed = 0.9;
  else if (name === 'golden_axe' || name === 'diamond_axe' || name === 'netherite_axe') baseSpeed = 1.0;
  else if (name === 'trident') baseSpeed = 1.1;
  else if (name === 'mace') baseSpeed = 0.6;
  else if (name.endsWith('_shovel') || name.endsWith('_pickaxe')) baseSpeed = 1.0;

  const haste = getBotEffectLevel('haste');
  const fatigue = getBotEffectLevel('mining_fatigue');
  const mult = Math.max(0.4, 1.0 + 0.1 * haste - 0.1 * fatigue);
  return Math.ceil(1000 / (baseSpeed * mult));
}

function getWeaponScore(item, tiers) {
  if (!item || !tiers[item.name]) return 0;
  let score = tiers[item.name];
  const ench = parseItemEnchants(item);
  if (ench.sharpness) score += 50 + ench.sharpness * 55;
  if (ench.fire_aspect) score += ench.fire_aspect * 25;
  if (ench.knockback) score += ench.knockback * 10;
  if (ench.sweeping_edge) score += ench.sweeping_edge * 8;
  if (ench.unbreaking) score += ench.unbreaking * 3;
  if (ench.mending) score += 6;
  return score;
}

function getBestWeapon(tiers) {
  if (!bot) return null;
  let best = null;
  let bestScore = 0;
  for (const item of bot.inventory.items()) {
    const score = getWeaponScore(item, tiers);
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function isTargetUsingItem(entity) {
  if (!entity || entity.type !== 'player') return false;
  const handFlags = entity.metadata?.[8];
  return typeof handFlags === 'number' && (handFlags & 0x01) !== 0;
}

function isTargetBlockingWithShield(entity) {
  if (!isTargetUsingItem(entity)) return false;
  const mainItem = entity.equipment?.[0]?.name || entity.heldItem?.name || '';
  const offItem = entity.equipment?.[1]?.name || '';
  return mainItem === 'shield' || offItem === 'shield';
}

function isTargetHoldingAxe(entity) {
  if (!entity || entity.type !== 'player') return false;
  const mainItem = entity.equipment?.[0]?.name || entity.heldItem?.name || '';
  return mainItem.endsWith('_axe');
}

function isTargetFacingAway(target) {
  if (!bot?.entity || !target) return false;
  const dx = bot.entity.position.x - target.position.x;
  const dz = bot.entity.position.z - target.position.z;
  const angleToBot = Math.atan2(-dx, -dz);
  return Math.abs(wrapAngle(angleToBot - target.yaw)) > Math.PI * 0.58;
}

function getNearestHitboxInfo(eyePos, target, leadTicks = 0) {
  const halfW = (target.width || 0.6) / 2;
  const h = target.height || 1.8;

  const rnx = Math.max(target.position.x - halfW, Math.min(target.position.x + halfW, eyePos.x));
  const rny = Math.max(target.position.y, Math.min(target.position.y + h, eyePos.y));
  const rnz = Math.max(target.position.z - halfW, Math.min(target.position.z + halfW, eyePos.z));
  const rawDist = Math.hypot(rnx - eyePos.x, rny - eyePos.y, rnz - eyePos.z);

  const vx = Math.max(-0.35, Math.min(0.35, (target.velocity?.x || 0) * leadTicks));
  const vz = Math.max(-0.35, Math.min(0.35, (target.velocity?.z || 0) * leadTicks));
  const cx = target.position.x + vx;
  const cy = target.position.y;
  const cz = target.position.z + vz;

  const pnx = Math.max(cx - halfW, Math.min(cx + halfW, eyePos.x));
  const pny = Math.max(cy, Math.min(cy + h, eyePos.y));
  const pnz = Math.max(cz - halfW, Math.min(cz + halfW, eyePos.z));
  const predDist = Math.hypot(pnx - eyePos.x, pny - eyePos.y, pnz - eyePos.z);

  const aimPoint = target.position.offset(
    vx + combatAimDrift.x,
    Math.min(h - 0.15, Math.max(0.2, h * 0.72 + combatAimDrift.y)),
    vz + combatAimDrift.z
  );

  return { rawDist, predDist, aimPoint };
}

function hasFloorBelow(pos) {
  if (!bot) return true;
  for (const dy of [-0.25, -1.25, -2.25]) {
    const b = bot.blockAt(pos.offset(0, dy, 0));
    if (!b || HAZARD_BLOCKS.has(b.name)) continue;
    if (b.boundingBox === 'block' || (Array.isArray(b.shapes) && b.shapes.length > 0)) {
      return true;
    }
  }
  return false;
}

function hasLineOfSight(eyePos, targetPos) {
  if (!bot?.world?.raycast) return true;
  try {
    const dir = targetPos.minus(eyePos);
    const dist = dir.norm();
    if (dist < 0.2) return true;
    const hit = bot.world.raycast(
      eyePos,
      dir.normalize(),
      Math.max(0.1, dist - 0.35),
      (b) => b.boundingBox === 'block'
    );
    return !hit;
  } catch {
    return true;
  }
}

async function maintainCombatOffhand(profile, forceNow = false) {
  if (!bot || isEating || combatEquipBusy || combatUsingUtility) return;
  const now = Date.now();
  if (!forceNow && now - combatLastOffhandCheck < profile.offhandCheckMs) return;
  combatLastOffhandCheck = now;

  const isTechno = pvpMode === 'technoblade';
  const offhand = bot.inventory.slots[45];
  const inv = bot.inventory.items();
  const totem = cfg.autoTotem ? inv.find((i) => i.name === 'totem_of_undying' && i.slot !== 45) : null;
  const shield = inv.find((i) => i.name === 'shield' && i.slot !== 45);

  const shouldTotem =
    cfg.autoTotem &&
    Boolean(totem || offhand?.name === 'totem_of_undying') &&
    (isTechno || combatSawExplosives || (combatTarget && combatTarget.type === 'player') || bot.health <= 16);

  if (shouldTotem && offhand?.name === 'totem_of_undying') return;
  if (!shouldTotem && (!shield || offhand?.name === 'shield' || offhand?.name === 'totem_of_undying')) return;

  combatEquipBusy = true;
  try {
    if (shouldTotem && totem && offhand?.name !== 'totem_of_undying') {
      if (combatBlocking) {
        try { bot.deactivateItem(); } catch {}
        combatBlocking = false;
      }
      await bot.equip(totem, 'off-hand');
      console.log(`[COMBAT] Equipped Totem of Undying (remaining: ${countItemInInvAndOffhand('totem_of_undying')}).`);
    } else if (!shouldTotem && shield && offhand?.name !== 'shield' && offhand?.name !== 'totem_of_undying') {
      await bot.equip(shield, 'off-hand');
    }
  } catch {
  } finally {
    combatEquipBusy = false;
  }
}

async function maintainCombatWeapon(target, profile, wantMace = false) {
  if (!bot || isEating || combatEquipBusy || combatUsingUtility) return;
  const now = Date.now();
  if (!wantMace && now - combatLastWeaponCheck < profile.weaponCheckMs) return;
  combatLastWeaponCheck = now;

  const isTechno = pvpMode === 'technoblade';
  const bestSword = getBestWeapon(SWORD_TIERS);
  const bestAxe = getBestWeapon(AXE_TIERS);
  const mace = bot.inventory.items().find((i) => i.name === 'mace') || null;
  const targetBlocking = isTargetBlockingWithShield(target);

  if (targetBlocking && bestAxe && now > combatTargetShieldBrokenUntil) {
    combatWantAxeUntil = now + 900;
    combatWantAxeForShield = true;
  } else if (now >= combatWantAxeUntil) {
    combatWantAxeForShield = false;
  }

  let desired = bestSword || bestAxe;
  if (wantMace && mace) {
    desired = mace;
  } else if (now < combatWantAxeUntil && bestAxe) {
    desired = bestAxe;
  }

  if (desired && bot.heldItem?.name !== desired.name) {
    combatEquipBusy = true;
    try {
      await bot.equip(desired, 'hand');
      const swapNow = Date.now();
      if (wantMace && desired.name === 'mace') {
        combatNextAttackAt = swapNow + 70;
      } else if (combatWantAxeForShield && desired.name.endsWith('_axe')) {
        combatNextAttackAt = swapNow + Math.floor(rand(105, 175));
      } else {
        const baseCd = getWeaponCooldownMs(desired);
        const pad = isTechno ? rand(10, 35) : rand(20, 75);
        combatNextAttackAt = swapNow + Math.max(250, Math.floor(baseCd + pad));
      }
    } catch {
    } finally {
      combatEquipBusy = false;
    }
  }
}

function resetMoveCache() {
  combatLastControl = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
  };
}

function setMoveControls(forward, back, left, right, jump, sprint) {
  if (!bot) return;
  const next = {
    forward: Boolean(forward),
    back: Boolean(back),
    left: Boolean(left),
    right: Boolean(right),
    jump: Boolean(jump),
    sprint: Boolean(sprint),
  };
  for (const key of CONTROL_KEYS) {
    if (combatLastControl[key] !== next[key]) {
      combatLastControl[key] = next[key];
      bot.setControlState(key, next[key]);
    }
  }
}

function chooseBlindSpotStrafe(target, botPos) {
  const dx = botPos.x - target.position.x;
  const dz = botPos.z - target.position.z;
  const targetFwdX = -Math.sin(target.yaw);
  const targetFwdZ = -Math.cos(target.yaw);
  const cross = targetFwdX * dz - targetFwdZ * dx;
  if (Math.random() < 0.25) {
    return combatStrafeDir === 'left' ? 'right' : 'left';
  }
  return cross >= 0 ? 'right' : 'left';
}

function resetCombatFlags() {
  combatPathActive = false;
  combatPathStartedAt = 0;
  combatPathFailedAt = 0;
  combatProgressPos = null;
  combatProgressCheckAt = 0;
  combatDetourUntil = 0;
  combatLastObstacleDigAt = 0;
  combatLastPillarAttemptAt = 0;
  combatPillarFailCount = 0;
  combatPillarBackoffUntil = 0;
  combatCritJumpActive = false;
  combatJumpStartedAt = 0;
  combatJumpHoldUntil = 0;
  combatJumpResetHoldUntil = 0;
  combatAirborneSince = 0;
  combatSprintResetUntil = 0;
  combatNextAttackAt = 0;
  combatLastStrafeFlipAt = Date.now();
  combatLostSightAt = 0;
  combatTargetShieldBrokenUntil = 0;
  combatWantAxeUntil = 0;
  combatWantAxeForShield = false;
  combatBlockStartedAt = 0;
  combatLastOffhandCheck = 0;
  combatLastWeaponCheck = 0;
  combatLastArmorCheck = 0;
  combatLastDefendTrigger = 0;
  combatLastHealAttempt = 0;
  combatHealReset = false;
  combatHealResetStartedAt = 0;
  combatHealWeaveAt = 0;
  combatComboHits = 0;
  combatTakenStreak = 0;
  combatFallPeakY = 0;
  combatCrossbowCharging = false;
  combatCrossbowStartAt = 0;
  combatBowCharging = false;
  combatBowStartAt = 0;
  combatNotifiedNoFood = false;
  combatBuffedThisFight = false;
  combatLastFireResAt = 0;
  combatWaterPlacedPos = null;
  combatWaterPickUpAt = 0;
  combatLastWaterAt = 0;
  combatLavaPlacedPos = null;
  combatLavaPickUpAt = 0;
  combatLastLavaAt = 0;
  combatLastWebBreakAt = 0;
  combatLastBlastScanAt = 0;
  combatCachedBlastThreat = null;
  combatLastBlastBlockAt = 0;
  combatSawExplosives = false;
  combatBlastArmorChecked = false;
  combatLastMilkAt = 0;
  combatCleanseReset = false;
  combatCleanseStartedAt = 0;
  if (combatTotemTimer) {
    clearTimeout(combatTotemTimer);
    combatTotemTimer = null;
  }
}

function startCombat(target, retreatFirst = false) {
  if (!bot?.entity || !target || !target.isValid) return false;
  if (target.id === bot.entity.id) return false;

  combatSessionId += 1;
  bot.pathfinder.setGoal(null);
  try { bot.collectBlock.cancelTask(); } catch {}
  if (bot.targetDigBlock) {
    try { bot.stopDigging(); } catch {}
  }

  bot.clearControlStates();
  resetMoveCache();
  resetCombatFlags();

  const profile = getPvpProfile();
  combatTarget = target;
  combatRetreating = Boolean(retreatFirst);
  combatTotemCount = countItemInInvAndOffhand('totem_of_undying');
  combatFallPeakY = bot.entity.position.y;
  combatStartY = bot.entity.position.y;
  combatProgressPos = bot.entity.position.clone();
  combatProgressCheckAt = Date.now();
  isFighting = true;
  busy = true;
  combatStrafeSwitchAt = Date.now() + Math.floor(rand(profile.strafeMinMs, profile.strafeMaxMs));
  combatNextAttackAt = Date.now() + Math.floor(rand(140, 260));
  console.log(
    `[COMBAT] Engaging ${target.username || target.name} (mode=${pvpMode}, crits=${combatAllowCrits}, totems=${combatTotemCount}, lava=${countItemInInvAndOffhand('lava_bucket')}, blocks=${countScaffoldBlocks()}, retreat=${combatRetreating})`
  );
  return true;
}

function stopCombat(skipEquip = false) {
  combatSessionId += 1;
  if (bot) {
    if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
      try { bot.deactivateItem(); } catch {}
    }
    if (bot.targetDigBlock) {
      try { bot.stopDigging(); } catch {}
    }
  }
  combatBlocking = false;
  combatCrossbowCharging = false;
  combatBowCharging = false;
  resetCombatFlags();
  const wasFighting = isFighting;
  combatTarget = null;
  combatRetreating = false;
  isFighting = false;
  if (wasFighting) busy = false;
  if (bot) {
    try { bot.pathfinder.setGoal(null); } catch {}
    bot.clearControlStates();
    resetMoveCache();
    if (!skipEquip) {
      equipPlayerHead().catch(() => {});
    }
  }
}

function runCombatTick() {
  if (!bot || !bot.entity || !isFighting || combatUsingUtility) return;
  const target = combatTarget;

  if (!target || !target.isValid) {
    stopCombat();
    notify('Target defeated or lost.');
    return;
  }

  const now = Date.now();
  const isTechno = pvpMode === 'technoblade';
  const profile = getPvpProfile();
  const botPos = bot.entity.position;
  const eyePos = botPos.offset(0, 1.62, 0);
  const centerDist = botPos.distanceTo(target.position);
  const horizDist = Math.hypot(target.position.x - botPos.x, target.position.z - botPos.z);
  const targetDy = target.position.y - botPos.y;

  if (centerDist > profile.maxChaseDist) {
    stopCombat();
    notify(`Target ran out of range (over ${profile.maxChaseDist} blocks) — disengaging.`);
    return;
  }

  // Fallback totem pop detection (respects human-like reaction delay)
  const curTotems = countItemInInvAndOffhand('totem_of_undying');
  if (curTotems < combatTotemCount && now - combatLastTotemPopAt > 1500) {
    combatLastTotemPopAt = now;
    const mySession = combatSessionId;
    if (combatTotemTimer) clearTimeout(combatTotemTimer);
    combatTotemTimer = setTimeout(() => {
      combatTotemTimer = null;
      if (bot && isFighting && mySession === combatSessionId) {
        maintainCombatOffhand(getPvpProfile(), true).catch(() => {});
      }
    }, Math.floor(rand(profile.totemReactMinMs, profile.totemReactMaxMs)));
    console.log(`[COMBAT] Totem popped! Remaining: ${curTotems}`);
    if (isTechno) {
      notify(`Totem popped! Remaining totems: **${curTotems}**.`);
    }
  }
  combatTotemCount = curTotems;

  // Track grounded vs airborne & fall peak for crits / mace smash
  if (bot.entity.onGround) {
    combatAirborneSince = 0;
    combatFallPeakY = botPos.y;
    if (combatCritJumpActive && now - combatJumpStartedAt > 250) {
      combatCritJumpActive = false;
      combatJumpStartedAt = 0;
    }
  } else {
    if (!combatAirborneSince) {
      combatAirborneSince = now;
      combatFallPeakY = botPos.y;
    } else if (botPos.y > combatFallPeakY) {
      combatFallPeakY = botPos.y;
    }
  }
  const fallDist = !bot.entity.onGround ? Math.max(0, combatFallPeakY - botPos.y) : 0;

  const hasGapple = hasAnyGapple();
  const hasFood = hasAnyEdibleFood();
  const outOfFood = bot.food <= 6;
  const onSkyBase = isNearHome(cfg.skyHome, 25);
  const allowTerrainMod = !onSkyBase && !manualDigOff;
  const hasWaterBucket = Boolean(bot.inventory.items().find((i) => i.name === 'water_bucket'));
  const hasLavaBucket = Boolean(bot.inventory.items().find((i) => i.name === 'lava_bucket'));
  const hasFireRes = hasBotEffect('fire_resistance');

  if (outOfFood && !hasFood && !hasGapple && !combatNotifiedNoFood) {
    combatNotifiedNoFood = true;
    notify('Out of food during PvP — staying in the fight (not returning home).');
  }

  maintainCombatOffhand(profile).catch(() => {});

  // Replace broken armor mid-fight if spares exist (never touches helmet slot 5)
  if ((isTechno || combatSawExplosives) && !isEating && now - combatLastArmorCheck > 900) {
    combatLastArmorCheck = now;
    const missingArmor = ARMOR_SLOTS.some(({ slotIndex }) => !bot.inventory.slots[slotIndex]);
    if (missingArmor) {
      equipBestArmor({ allowInCombat: true, emptyOnly: true }).catch(() => {});
    } else if (combatSawExplosives && !combatBlastArmorChecked) {
      combatBlastArmorChecked = true;
      equipBestArmor({ allowInCombat: true, emptyOnly: false }).catch(() => {});
    }
  }

  if (now >= combatAimDrift.nextAt) {
    combatAimDrift = {
      x: rand(-profile.aimDriftX, profile.aimDriftX),
      y: rand(-profile.aimDriftY, profile.aimDriftY),
      z: rand(-profile.aimDriftX, profile.aimDriftX),
      nextAt: now + Math.floor(rand(profile.aimDriftMsMin, profile.aimDriftMsMax)),
    };
  }

  // ---- PRIORITY 1: LAVA & FIRE DEFENSE ----
  const hazards = getFeetHazards(botPos);
  if ((hazards.inLava || hazards.isBurning) && !hasFireRes && !isEating && !combatEquipBusy) {
    if (cfg.autoPotions && now - combatLastFireResAt > 3000) {
      const firePot = findPotion('fire_resistance', true);
      if (firePot) {
        combatLastFireResAt = now;
        stopLivePathFollow();
        usePotionItem(firePot, 'fire_resistance').catch(() => {});
        return;
      }
    }
    if (cfg.autoWater && !isDimensionDry() && hasWaterBucket && now - combatLastWaterAt > 1800) {
      stopLivePathFollow();
      placeWaterAtFeet(hazards.inLava ? 'lava' : 'fire', hazards.inLava ? 1300 : 800).catch(() => {});
      return;
    }
    if (hazards.inLava) {
      stopLivePathFollow();
      if (
        cfg.autoPearls &&
        allowTerrainMod &&
        bot.health <= 14 &&
        now - combatLastPearlAt > 4500 &&
        countItemInInvAndOffhand('ender_pearl') >= 1
      ) {
        const dx = target.position.x - botPos.x;
        const dz = target.position.z - botPos.z;
        const mag = Math.hypot(dx, dz) || 1;
        const outSpot = botPos.offset((dx / mag) * 10, 2, (dz / mag) * 10);
        throwEnderPearlToward(outSpot).catch(() => {});
        return;
      }
      smoothLookToward(target.position, profile.maxTurnDeg, profile.turnGain);
      setMoveControls(true, false, false, false, true, false);
      return;
    }
  }

  // ---- PRIORITY 2: END CRYSTAL & CHARGED RESPAWN ANCHOR DEFENSE ----
  const blastThreat = cfg.autoBlastDefense ? findBlastThreat(botPos) : null;
  if (blastThreat) {
    if (!combatSawExplosives) {
      combatSawExplosives = true;
      combatBlastArmorChecked = false;
      combatLastOffhandCheck = 0;
      console.log(`[COMBAT] Explosive threat spotted: ${blastThreat.type} (${blastThreat.dist.toFixed(1)} blocks).`);
    }
    if (
      blastThreat.type === 'crystal' &&
      blastThreat.dist <= 5.2 &&
      cfg.autoWater &&
      !isDimensionDry() &&
      hasWaterBucket &&
      !isEating &&
      now - combatLastWaterAt > 2000
    ) {
      stopLivePathFollow();
      placeWaterAtFeet('crystal_blast', 2000).catch(() => {});
      return;
    }
    if (
      !manualDigOff &&
      !isEating &&
      blastThreat.dist <= 4.6 &&
      now - combatLastBlastBlockAt > 1250 &&
      findBlastShieldBlockItem()
    ) {
      stopLivePathFollow();
      placeShieldBlockBetween(blastThreat.pos).catch(() => {});
      return;
    }
    if (blastThreat.dist <= 4.4 && !combatRetreating && !isEating) {
      stopLivePathFollow();
      let awayDx = botPos.x - blastThreat.pos.x;
      let awayDz = botPos.z - blastThreat.pos.z;
      if (Math.hypot(awayDx, awayDz) < 0.05) {
        awayDx = -Math.sin(bot.entity.yaw);
        awayDz = -Math.cos(bot.entity.yaw);
      }
      if (
        cfg.autoPearls &&
        allowTerrainMod &&
        bot.health <= 10 &&
        blastThreat.dist <= 3.3 &&
        now - combatLastPearlAt > 5000 &&
        countItemInInvAndOffhand('ender_pearl') >= 1
      ) {
        const mag = Math.hypot(awayDx, awayDz) || 1;
        throwEnderPearlToward(botPos.offset((awayDx / mag) * 14, 0, (awayDz / mag) * 14)).catch(() => {});
        return;
      }
      const hasShieldOffhand = bot.inventory.slots[45]?.name === 'shield';
      if (hasShieldOffhand) {
        smoothLookToward(blastThreat.pos, profile.maxTurnDeg + 2, profile.turnGain);
        setMoveControls(false, !onSkyBase, false, false, false, false);
        if (!combatBlocking) {
          try {
            bot.activateItem(true);
            combatBlocking = true;
            combatBlockStartedAt = now;
          } catch {}
        }
      } else {
        smoothLookToward(botPos.offset(awayDx * 3, 1.4, awayDz * 3), profile.maxTurnDeg + 2, profile.turnGain);
        const safeFwd = hasFloorBelow(botPos.offset(-Math.sin(bot.entity.yaw) * 1.4, 0, -Math.cos(bot.entity.yaw) * 1.4));
        setMoveControls(safeFwd, false, false, false, safeFwd && bot.entity.onGround && !onSkyBase, safeFwd && !outOfFood);
      }
      return;
    }
  }

  // ---- PRIORITY 3: COBWEB ESCAPE (even at melee distance & on sky base) ----
  if (hazards.inCobweb && !isEating && !combatEquipBusy) {
    stopLivePathFollow();
    if (cfg.autoWater && !isDimensionDry() && hasWaterBucket && now - combatLastWaterAt > 1500) {
      placeWaterAtFeet('cobweb', 800).catch(() => {});
      return;
    }
    const webBlock = hazards.footBlock?.name === 'cobweb' ? hazards.footBlock : hazards.torsoBlock;
    if (webBlock && now - combatLastWebBreakAt > 450) {
      clearCobwebAtFeet(webBlock).catch(() => {});
      return;
    }
  }

  // ---- PRIORITY 4: PICK UP PLACED WATER & LAVA BUCKETS ----
  if (
    combatWaterPlacedPos &&
    now >= combatWaterPickUpAt &&
    !hazards.inLava &&
    !hazards.isBurning &&
    !hazards.inCobweb &&
    !blastThreat &&
    !isEating
  ) {
    pickupPlacedWater().catch(() => {});
    return;
  }

  if (combatLavaPlacedPos && now >= combatLavaPickUpAt && !isEating && !combatEquipBusy) {
    stopLivePathFollow();
    pickupPlacedLava().catch(() => {});
    return;
  }

  // ---- MANUAL RETREAT MODE (only when user explicitly runs !retreat — still never runs /home) ----
  if (combatRetreating) {
    combatHealReset = false;
    combatCleanseReset = false;
    stopLivePathFollow();
    if (combatBlocking && now - combatBlockStartedAt > 1200) {
      try { bot.deactivateItem(); } catch {}
      combatBlocking = false;
    }

    let awayDx = botPos.x - target.position.x;
    let awayDz = botPos.z - target.position.z;
    if (Math.hypot(awayDx, awayDz) < 0.05) {
      awayDx = -Math.sin(bot.entity.yaw);
      awayDz = -Math.cos(bot.entity.yaw);
    }
    smoothLookToward(botPos.offset(awayDx * 3, 1.4, awayDz * 3), profile.maxTurnDeg + 2, profile.turnGain);

    const safeForward = hasFloorBelow(
      botPos.offset(-Math.sin(bot.entity.yaw) * 1.4, 0, -Math.cos(bot.entity.yaw) * 1.4)
    );
    const wantJump = safeForward && bot.entity.onGround && !onSkyBase && !isEating && !outOfFood;
    setMoveControls(safeForward, false, false, false, wantJump, safeForward && !isEating && !outOfFood);

    if (!isEating && !combatBlocking && centerDist < 3.6 && bot.inventory.slots[45]?.name === 'shield' && !isTargetHoldingAxe(target)) {
      try {
        bot.activateItem(true);
        combatBlocking = true;
        combatBlockStartedAt = now;
      } catch {}
    }
    return;
  }

  // ---- PRIORITY 5: DEBUFF CLEANSING ----
  if (cfg.autoMilk && !isEating && !combatEquipBusy) {
    const activeDebuffs = getActiveDebuffs();
    if (activeDebuffs.length > 0 && now - combatLastMilkAt > 3500) {
      const honey = bot.inventory.items().find((i) => i.name === 'honey_bottle');
      const milk = bot.inventory.items().find((i) => i.name === 'milk_bucket');
      const hasPoisonOnly = activeDebuffs.length === 1 && activeDebuffs[0] === 'poison';
      const hasPositiveBuff =
        hasBotEffect('strength') || hasBotEffect('speed') || hasBotEffect('fire_resistance') || hasBotEffect('regeneration');
      const milkSafe = !(hasFireRes && (hazards.inLava || hazards.isBurning));
      const severeDebuff = activeDebuffs.some((d) => d === 'wither' || d === 'poison' || d === 'weakness' || d === 'slowness' || d === 'mining_fatigue' || d === 'blindness' || d === 'darkness');

      if (honey && (hasPoisonOnly || (activeDebuffs.includes('poison') && hasPositiveBuff))) {
        if (!combatCleanseReset) {
          combatCleanseReset = true;
          combatCleanseStartedAt = now;
        }
        if (centerDist >= 3.8 || bot.health <= 10 || now - combatCleanseStartedAt >= 900) {
          combatCleanseReset = false;
          combatLastMilkAt = now;
          stopLivePathFollow();
          drinkUtilityItem(honey, 'honey_bottle').catch(() => {});
          return;
        }
      } else if (milk && milkSafe && (isTechno ? severeDebuff : activeDebuffs.some((d) => d === 'wither' || d === 'poison' || d === 'weakness' || d === 'slowness'))) {
        if (!combatCleanseReset) {
          combatCleanseReset = true;
          combatCleanseStartedAt = now;
        }
        if (centerDist >= 4.2 || bot.health <= 10 || now - combatCleanseStartedAt >= 1000) {
          combatCleanseReset = false;
          combatLastMilkAt = now;
          stopLivePathFollow();
          drinkUtilityItem(milk, 'milk_bucket').catch(() => {});
          return;
        }
      } else {
        combatCleanseReset = false;
      }

      if (combatCleanseReset) {
        stopLivePathFollow();
        let awayDx = botPos.x - target.position.x;
        let awayDz = botPos.z - target.position.z;
        if (Math.hypot(awayDx, awayDz) < 0.05) {
          awayDx = -Math.sin(bot.entity.yaw);
          awayDz = -Math.cos(bot.entity.yaw);
        }
        smoothLookToward(botPos.offset(awayDx * 3, 1.4, awayDz * 3), profile.maxTurnDeg + 2, profile.turnGain);
        const safeFwd = hasFloorBelow(botPos.offset(-Math.sin(bot.entity.yaw) * 1.4, 0, -Math.cos(bot.entity.yaw) * 1.4));
        setMoveControls(safeFwd, false, false, false, safeFwd && bot.entity.onGround && !onSkyBase && !outOfFood, safeFwd && !outOfFood);
        return;
      }
    } else if (activeDebuffs.length === 0) {
      combatCleanseReset = false;
    }
  }

  // ---- INSTANT HEALING & BUFF POTIONS (technoblade mode) ----
  if (isTechno && cfg.autoPotions && !isEating && !combatEquipBusy) {
    if (bot.health <= 12 && now - combatLastHealPotAt > 3500) {
      const healPot = findPotion('healing', true);
      if (healPot) {
        combatLastHealPotAt = now;
        stopLivePathFollow();
        usePotionItem(healPot, 'healing').catch(() => {});
        return;
      }
    }
    if (!combatBuffedThisFight && now - combatLastBuffPotAt > 2000 && centerDist >= 3.0 && targetDy < 3.0) {
      const buffPot =
        (!hasBotEffect('strength') && findPotion('strength', true)) ||
        (!hasBotEffect('speed') && findPotion('swiftness', true)) ||
        (!hasBotEffect('regeneration') && findPotion('regeneration', true)) ||
        null;
      if (buffPot) {
        combatLastBuffPotAt = now;
        stopLivePathFollow();
        usePotionItem(buffPot, getPotionKind(buffPot) || 'buff').catch(() => {});
        return;
      }
      combatBuffedThisFight = true;
    }
  }

  // ---- TECHNOBLADE TACTICAL HEAL-RESET (only when food/gapples exist; never runs /home) ----
  if (isTechno && (hasGapple || hasFood)) {
    const targetIsLow = typeof target.health === 'number' && target.health > 0 && target.health <= 7;
    const healHpGate = targetIsLow ? 8.5 : 14;
    const needUrgentHeal =
      (bot.health <= healHpGate && hasGapple) ||
      ((bot.health <= 10 || (outOfFood && !hasGapple)) && bot.food < 18 && hasFood);

    if (!combatHealReset && needUrgentHeal && now - combatLastHealAttempt > 2600) {
      combatHealReset = true;
      combatHealResetStartedAt = now;
      combatHealWeaveAt = now + 450;
      stopLivePathFollow();
      if (combatBlocking || combatCrossbowCharging || combatBowCharging) {
        try { bot.deactivateItem(); } catch {}
        combatBlocking = false;
        combatCrossbowCharging = false;
        combatBowCharging = false;
      }
    }

    if (combatHealReset) {
      const doneHealing =
        !isEating &&
        (bot.health >= 16 ||
          (!hasGapple && bot.food >= 16 && bot.health > 10) ||
          (now - combatHealResetStartedAt > 2500 && now - combatLastHealAttempt < 1800));

      if (doneHealing) {
        combatHealReset = false;
        combatLastWeaponCheck = 0;
      } else {
        if (
          cfg.autoPearls &&
          !onSkyBase &&
          bot.health <= 9.5 &&
          centerDist <= 4.8 &&
          countItemInInvAndOffhand('ender_pearl') >= 2 &&
          now - combatLastPearlAt > 5500
        ) {
          let awayDx = botPos.x - target.position.x;
          let awayDz = botPos.z - target.position.z;
          const mag = Math.hypot(awayDx, awayDz) || 1;
          const escapeSpot = botPos.offset((awayDx / mag) * 14, 0, (awayDz / mag) * 14);
          if (hasLineOfSight(eyePos, escapeSpot.offset(0, 1.4, 0))) {
            throwEnderPearlToward(escapeSpot).catch(() => {});
            return;
          }
        }

        let awayDx = botPos.x - target.position.x;
        let awayDz = botPos.z - target.position.z;
        if (Math.hypot(awayDx, awayDz) < 0.05) {
          awayDx = -Math.sin(bot.entity.yaw);
          awayDz = -Math.cos(bot.entity.yaw);
        }
        smoothLookToward(botPos.offset(awayDx * 3, 1.4, awayDz * 3), profile.maxTurnDeg + 2, profile.turnGain);

        if (now >= combatHealWeaveAt) {
          combatHealWeaveDir = combatHealWeaveDir === 'left' ? 'right' : 'left';
          combatHealWeaveAt = now + Math.floor(rand(380, 650));
        }

        const safeForward = hasFloorBelow(
          botPos.offset(-Math.sin(bot.entity.yaw) * 1.4, 0, -Math.cos(bot.entity.yaw) * 1.4)
        );
        const wantJump = safeForward && bot.entity.onGround && !onSkyBase && !isEating && !outOfFood;
        setMoveControls(
          safeForward,
          false,
          isEating && !onSkyBase && combatHealWeaveDir === 'left',
          isEating && !onSkyBase && combatHealWeaveDir === 'right',
          wantJump,
          safeForward && !isEating && !outOfFood
        );

        const readyToEat =
          !isEating &&
          now - combatLastHealAttempt > 1100 &&
          (centerDist >= 4.8 || targetDy >= 2.5 || bot.health <= 9 || now - combatHealResetStartedAt >= 1150);

        if (readyToEat) {
          combatLastHealAttempt = now;
          eatBestItem(hasGapple, bot.health > 10).catch(() => {});
        }
        return;
      }
    }
  }

  // ---- ENGAGE MODE ----
  const { rawDist, predDist, aimPoint } = getNearestHitboxInfo(eyePos, target, profile.leadTicks);
  const canSee = hasLineOfSight(eyePos, aimPoint);
  const isPillaredUp = targetDy >= 2.2 && horizDist <= 9.5;

  if (combatBowCharging) {
    const bowAim = getProjectileAimAngles(eyePos, target, 3.0, 0.05);
    smoothLookAngles(bowAim.yaw, bowAim.pitch, profile.maxTurnDeg + 1, profile.turnGain);
    const tooCloseForBow = centerDist < 3.4 && targetDy < 2.0;
    if (tooCloseForBow || !canSee || isEating || now - combatBowStartAt > 1800) {
      try { bot.deactivateItem(); } catch {}
      combatBowCharging = false;
      combatLastWeaponCheck = 0;
    } else if (now - combatBowStartAt >= combatBowFullDrawMs) {
      try { bot.deactivateItem(); } catch {}
      combatBowCharging = false;
      combatLastBowAt = now;
      combatLastWeaponCheck = 0;
      console.log(`[COMBAT] Shot bow (horiz=${bowAim.horiz.toFixed(1)}, dy=${targetDy.toFixed(1)}).`);
      return;
    } else {
      const bowStrafe = !onSkyBase && !isPillaredUp;
      setMoveControls(false, false, bowStrafe && combatStrafeDir === 'left', bowStrafe && combatStrafeDir === 'right', false, false);
      return;
    }
  }

  if (combatCrossbowCharging) {
    const cbAim = getProjectileAimAngles(eyePos, target, 3.15, 0.05);
    smoothLookAngles(cbAim.yaw, cbAim.pitch, profile.maxTurnDeg + 1, profile.turnGain);
    if ((centerDist < 4.5 && targetDy < 2.0) || !canSee || now - combatCrossbowStartAt > 1800) {
      try { bot.deactivateItem(); } catch {}
      combatCrossbowCharging = false;
      combatLastWeaponCheck = 0;
    } else if (now - combatCrossbowStartAt >= 1290) {
      try { bot.deactivateItem(); } catch {}
      combatCrossbowCharging = false;
      combatLastCrossbowAt = now - 2600;
      return;
    } else {
      setMoveControls(centerDist > 8, false, false, false, bot.entity.isCollidedHorizontally && bot.entity.onGround, false);
      return;
    }
  }

  // ---- ANTI-PILLAR COUNTER ----
  if (isPillaredUp && !isEating && rawDist > profile.maxReach - 0.1) {
    if (allowTerrainMod && now - combatLastObstacleDigAt > 900) {
      const breakBlock = findPillarBlockToBreak(target, botPos, eyePos);
      if (breakBlock) {
        stopLivePathFollow();
        combatLastObstacleDigAt = now;
        digSingleBlockSmooth(breakBlock, true).catch(() => {});
        return;
      }
    }

    if (canSee && centerDist >= 3.2 && centerDist <= 26) {
      if (cfg.autoCrossbow && now - combatLastCrossbowAt > 2400) {
        const charged = bot.inventory.items().find((i) => isCrossbowCharged(i));
        if (charged) {
          stopLivePathFollow();
          fireChargedCrossbow(target).catch(() => {});
          return;
        }
      }
      if (cfg.autoBow && hasAnyArrow() && now - combatLastBowAt > 1900 && !combatEquipBusy) {
        const bow = bot.inventory.items().find((i) => i.name === 'bow');
        if (bow) {
          stopLivePathFollow();
          combatBowCharging = true;
          combatBowStartAt = now;
          combatBowFullDrawMs = Math.floor(rand(960, 1140));
          combatEquipBusy = true;
          const mySession = combatSessionId;
          bot
            .equip(bow, 'hand')
            .then(() => {
              if (bot?.entity && combatBowCharging && mySession === combatSessionId) {
                bot.activateItem();
              }
            })
            .catch(() => {
              combatBowCharging = false;
            })
            .finally(() => {
              combatEquipBusy = false;
            });
          return;
        }
      }
    }

    if (
      cfg.autoPearls &&
      allowTerrainMod &&
      canSee &&
      targetDy >= 3.8 &&
      centerDist >= 5.0 &&
      centerDist <= 26 &&
      (bot.health >= 11 || (curTotems > 0 && bot.health >= 8)) &&
      now - combatLastPearlAt > 5000 &&
      countItemInInvAndOffhand('ender_pearl') >= 1
    ) {
      stopLivePathFollow();
      throwEnderPearlToward(target.position.offset(0, 0.5, 0)).catch(() => {});
      return;
    }

    if (
      cfg.autoPillar &&
      allowTerrainMod &&
      countScaffoldBlocks() >= 2 &&
      botPos.y - combatStartY < cfg.maxPillarHeight &&
      now >= combatPillarBackoffUntil &&
      now - combatLastPillarAttemptAt > 480
    ) {
      if (horizDist >= 1.15 && horizDist <= 3.6 && bot.entity.onGround) {
        stopLivePathFollow();
        pillarUpOneBlock().catch(() => {});
        return;
      }
      stopLivePathFollow();
      smoothLookToward(target.position.offset(0, 0.5, 0), profile.maxTurnDeg, profile.turnGain);
      const stepBack = horizDist < 1.15;
      const stepFwd = horizDist > 3.6;
      setMoveControls(stepFwd, stepBack, false, false, stepFwd && bot.entity.isCollidedHorizontally && bot.entity.onGround, false);
      return;
    }

    if (!combatPathActive && allowTerrainMod && now - combatPathFailedAt > 1800) {
      startLivePathFollow(target, onSkyBase);
      return;
    }
  }

  // ---- MID-RANGE CATCH-UP ----
  if (
    isTechno &&
    cfg.autoPearls &&
    allowTerrainMod &&
    !isEating &&
    canSee &&
    centerDist >= 10 &&
    centerDist <= 26 &&
    (bot.health >= 11 || (curTotems > 0 && bot.health >= 8)) &&
    now - combatLastPearlAt > 5000 &&
    countItemInInvAndOffhand('ender_pearl') >= 1
  ) {
    stopLivePathFollow();
    throwEnderPearlToward(target.position).catch(() => {});
    return;
  }

  if (
    cfg.autoCrossbow &&
    !isEating &&
    canSee &&
    centerDist >= 7.0 &&
    centerDist <= 22 &&
    now - combatLastCrossbowAt > 2500
  ) {
    const charged = bot.inventory.items().find((i) => isCrossbowCharged(i));
    if (charged) {
      stopLivePathFollow();
      fireChargedCrossbow(target).catch(() => {});
      return;
    }
  }

  if (
    isTechno &&
    cfg.autoCrossbow &&
    !isEating &&
    !combatEquipBusy &&
    canSee &&
    centerDist >= 11.5 &&
    centerDist <= 24 &&
    hasAnyProjectile() &&
    now - combatLastCrossbowAt > 5000
  ) {
    const cb = bot.inventory.items().find((i) => i.name === 'crossbow');
    if (cb && !isCrossbowCharged(cb)) {
      stopLivePathFollow();
      combatCrossbowCharging = true;
      combatCrossbowStartAt = now;
      combatEquipBusy = true;
      const mySession = combatSessionId;
      bot
        .equip(cb, 'hand')
        .then(() => {
          if (bot?.entity && combatCrossbowCharging && mySession === combatSessionId) {
            bot.activateItem();
          }
        })
        .catch(() => {
          combatCrossbowCharging = false;
        })
        .finally(() => {
          combatEquipBusy = false;
        });
      return;
    }
  }

  // ---- TREE / OBSTACLE PATHING & STUCK RECOVERY ----
  const obstacle = rawDist > 3.1 ? findObstacleAhead(botPos, target.position) : null;

  if (obstacle?.type === 'clearable' && allowTerrainMod && !isEating && now - combatLastObstacleDigAt > 750) {
    stopLivePathFollow();
    combatLastObstacleDigAt = now;
    digSingleBlockSmooth(obstacle.block, false).catch(() => {});
    return;
  }

  let isStuck = false;
  if (rawDist > 3.1 && !isEating && !combatBlocking) {
    if (!combatProgressPos) {
      combatProgressPos = botPos.clone();
      combatProgressCheckAt = now;
    } else if (now - combatProgressCheckAt >= 650) {
      const movedHoriz = Math.hypot(botPos.x - combatProgressPos.x, botPos.z - combatProgressPos.z);
      if (movedHoriz < 0.4) {
        isStuck = true;
      }
      combatProgressPos = botPos.clone();
      combatProgressCheckAt = now;
    }
  } else {
    combatProgressPos = botPos.clone();
    combatProgressCheckAt = now;
  }

  if (combatPathActive) {
    if (canSee && rawDist <= 3.1 && Math.abs(targetDy) <= 2.1 && !obstacle) {
      stopLivePathFollow();
    } else if (now - combatPathStartedAt > 1150 && isStuck) {
      stopLivePathFollow();
      combatDetourDir = chooseClearDetourSide(botPos, target.position);
      combatDetourUntil = now + Math.floor(rand(700, 1050));
      console.log(`[COMBAT] Path stalled — lateral detour (${combatDetourDir}) around obstacle.`);
    } else {
      return;
    }
  }

  if (now < combatDetourUntil) {
    smoothLookToward(aimPoint, profile.maxTurnDeg, profile.turnGain);
    const hop = bot.entity.isCollidedHorizontally && bot.entity.onGround && !onSkyBase;
    setMoveControls(true, false, combatDetourDir === 'left', combatDetourDir === 'right', hop, !outOfFood && !onSkyBase);
    return;
  }

  if (rawDist > 3.1 && !isEating) {
    if (!canSee) {
      if (!combatLostSightAt) combatLostSightAt = now;
    } else {
      combatLostSightAt = 0;
    }

    const lostSightTooLong = combatLostSightAt > 0 && now - combatLostSightAt > profile.losPathDelayMs;
    const solidAhead = obstacle?.type === 'solid';

    if (lostSightTooLong || solidAhead || isStuck) {
      if (now - combatPathFailedAt > 1600) {
        startLivePathFollow(target, onSkyBase);
        return;
      }
      combatDetourDir = chooseClearDetourSide(botPos, target.position);
      combatDetourUntil = now + Math.floor(rand(650, 950));
      return;
    }
  } else {
    combatLostSightAt = 0;
  }

  // ---- OFFENSIVE LAVA BUCKET (burns player, bypasses shields, disrupts eating) ----
  if (
    cfg.autoLava &&
    allowTerrainMod &&
    target.type === 'player' &&
    hasLavaBucket &&
    !combatLavaPlacedPos &&
    !isEating &&
    !combatEquipBusy &&
    targetDy <= 1.2 &&
    !isTargetBurningOrInFluid(target)
  ) {
    const targetBusy = isTargetUsingItem(target);
    const lavaCd = targetBusy ? Math.min(profile.lavaCooldownMs, 3500) : profile.lavaCooldownMs;
    const minSafeDist = hasFireRes ? 1.2 : 2.15;
    if (
      now - combatLastLavaAt >= lavaCd &&
      horizDist >= minSafeDist &&
      centerDist <= 4.35 &&
      canSee
    ) {
      stopLivePathFollow();
      placeLavaAtTarget(target).catch(() => {});
      return;
    }
  }

  // ---- MELEE COMBAT LOOP ----
  const wantMaceSmash =
    isTechno &&
    !bot.entity.onGround &&
    fallDist >= 1.8 &&
    rawDist <= 3.5 &&
    Boolean(bot.inventory.items().find((i) => i.name === 'mace'));

  maintainCombatWeapon(target, profile, wantMaceSmash).catch(() => {});

  const angleErrDeg = smoothLookToward(aimPoint, profile.maxTurnDeg, profile.turnGain);

  if (now >= combatStrafeSwitchAt) {
    combatStrafeDir = isTechno
      ? chooseBlindSpotStrafe(target, botPos)
      : combatStrafeDir === 'left'
        ? 'right'
        : 'left';
    combatStrafeSwitchAt = now + Math.floor(rand(profile.strafeMinMs, profile.strafeMaxMs));
    combatLastStrafeFlipAt = now;
  }

  if (hazards.inFire && !hasFireRes && !onSkyBase) {
    combatStrafeSwitchAt = now + 450;
  }

  const rightVecX = Math.cos(bot.entity.yaw);
  const rightVecZ = -Math.sin(bot.entity.yaw);
  const strafeSign = combatStrafeDir === 'left' ? -1 : 1;
  const strafeDest = botPos.offset(rightVecX * strafeSign * 1.3, 0, rightVecZ * strafeSign * 1.3);
  if ((!hasFloorBelow(strafeDest) || (!hasFireRes && isNearPlacedLava(strafeDest))) && now - combatLastStrafeFlipAt > 600) {
    combatStrafeDir = combatStrafeDir === 'left' ? 'right' : 'left';
    combatLastStrafeFlipAt = now;
  }

  const fwdDest = botPos.offset(-Math.sin(bot.entity.yaw) * 1.3, 0, -Math.cos(bot.entity.yaw) * 1.3);
  const safeFwd = (!onSkyBase || hasFloorBelow(fwdDest)) && (hasFireRes || !isNearPlacedLava(fwdDest));

  const takenCombo = isTechno && combatTakenStreak >= 2 && rawDist < 2.25;
  const shouldSTap = !onSkyBase && (rawDist < profile.sTapDist || takenCombo);
  const shouldMoveForward = safeFwd && !shouldSTap && rawDist > (combatCritJumpActive ? 1.95 : 1.75);
  const shouldStrafe = centerDist < 6.0 && !isEating;

  if (
    isTechno &&
    !isEating &&
    !combatBlocking &&
    !bot.entity.isInWater &&
    !bot.entity.isInLava &&
    bot.entity.onGround &&
    !onSkyBase &&
    now - combatLastHurtAt < 110 &&
    now > combatJumpResetHoldUntil
  ) {
    combatJumpResetHoldUntil = now + 155;
  }

  const msUntilSwing = combatNextAttackAt - now;
  const targetBlocking = isTargetBlockingWithShield(target);
  const shieldBrokenWindow = now < combatTargetShieldBrokenUntil;
  const critChance = isTechno
    ? outOfFood || shieldBrokenWindow || (typeof target.health === 'number' && target.health <= 10) || isTargetFacingAway(target)
      ? 0.85
      : combatComboHits >= 2
        ? 0.35
        : 0.55
    : pvpMode === 'aggressive'
      ? 0.62
      : 0.42;

  if (
    combatAllowCrits &&
    !combatCritJumpActive &&
    !isEating &&
    !combatBlocking &&
    !targetBlocking &&
    !bot.entity.isInWater &&
    !bot.entity.isInLava &&
    bot.entity.onGround &&
    rawDist >= 1.8 &&
    rawDist <= 3.1 &&
    msUntilSwing > 140 &&
    msUntilSwing < 400 &&
    Math.random() < critChance
  ) {
    combatCritJumpActive = true;
    combatJumpStartedAt = now;
    combatJumpHoldUntil = now + 180;
  }

  const wantJump =
    now < combatJumpHoldUntil ||
    now < combatJumpResetHoldUntil ||
    (shouldMoveForward && bot.entity.isCollidedHorizontally && bot.entity.onGround);

  const inSprintReset = now < combatSprintResetUntil;
  const fallingInCritJump =
    combatCritJumpActive && !bot.entity.onGround && bot.entity.velocity.y < 0;
  const shouldSprint =
    shouldMoveForward &&
    !outOfFood &&
    !inSprintReset &&
    !fallingInCritJump &&
    !isEating &&
    !combatBlocking;

  setMoveControls(
    shouldMoveForward,
    shouldSTap,
    shouldStrafe && combatStrafeDir === 'left',
    shouldStrafe && combatStrafeDir === 'right',
    wantJump,
    shouldSprint
  );

  // Smart shield-flick (avoids raising shield into an enemy holding an axe)
  const hasShield = bot.inventory.slots[45]?.name === 'shield';
  const enemyHasAxe = isTargetHoldingAxe(target);
  if (
    !isEating &&
    hasShield &&
    !enemyHasAxe &&
    !combatBlocking &&
    rawDist < 4.2 &&
    msUntilSwing > profile.shieldMinCdMs &&
    Math.random() < profile.shieldChance
  ) {
    try {
      bot.activateItem(true);
      combatBlocking = true;
      combatBlockStartedAt = now;
    } catch {}
  } else if (
    combatBlocking &&
    (enemyHasAxe || msUntilSwing <= profile.shieldDropCdMs || rawDist > 4.6 || now - combatBlockStartedAt > 700)
  ) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
  }

  if (!canSee) return;

  const validAirCrit =
    combatAllowCrits &&
    combatCritJumpActive &&
    !bot.entity.isInWater &&
    !bot.entity.isInLava &&
    !bot.getControlState('sprint') &&
    now - combatJumpStartedAt >= 240 &&
    bot.entity.velocity.y < -0.08;
  const validMaceHit =
    wantMaceSmash &&
    bot.heldItem?.name === 'mace' &&
    bot.entity.velocity.y < -0.12 &&
    rawDist <= 2.95;
  const stuckAirFallback = combatAirborneSince > 0 && now - combatAirborneSince > 700;
  const allowedSwingState = bot.entity.onGround || validAirCrit || validMaceHit || stuckAirFallback;

  const readyToSwing =
    !isEating &&
    !combatBlocking &&
    allowedSwingState &&
    now >= combatNextAttackAt &&
    predDist <= profile.maxReach &&
    rawDist <= profile.maxReach &&
    angleErrDeg <= profile.angleGateDeg;

  if (readyToSwing && target.isValid) {
    const heldName = bot.heldItem?.name || '';
    const baseCd = getWeaponCooldownMs(bot.heldItem);
    const jitter = isTechno
      ? Math.random() < 0.1
        ? rand(65, 115)
        : rand(12, 58)
      : pvpMode === 'aggressive'
        ? rand(12, 65)
        : Math.random() < 0.1
          ? rand(95, 190)
          : rand(20, 95);

    try {
      bot.attack(target);
    } catch {
      return;
    }
    combatComboHits += 1;
    combatTakenStreak = 0;
    combatNextAttackAt = now + Math.max(250, Math.floor(baseCd + jitter));
    combatSprintResetUntil = now + Math.floor(rand(profile.sprintResetMinMs, profile.sprintResetMaxMs));

    if (target.type === 'player' || cfg.combatTagMobs) {
      tagCombat(`hit ${target.username || target.name}`, null, true);
    }

    if (heldName.endsWith('_axe') && targetBlocking) {
      combatTargetShieldBrokenUntil = now + 4700;
      combatWantAxeUntil = 0;
      combatWantAxeForShield = false;
      combatLastWeaponCheck = 0;
    }
  }
}

// ---------------- Single-Pass Chest Sorting ----------------
async function sortNearbyChests() {
  if (!bot?.entity) return 'Bot is offline.';

  const chestIds = ['chest', 'trapped_chest', 'barrel']
    .map((n) => bot.registry.blocksByName[n]?.id)
    .filter(Boolean);

  const positions = bot.findBlocks({
    matching: chestIds,
    maxDistance: 12,
    count: 16,
  });

  if (positions.length === 0) return 'No chests or barrels found within 12 blocks.';

  const visited = new Set();
  let scanned = 0;
  let movedCount = 0;

  for (const pos of positions) {
    if (!bot?.entity) break;
    const key = `${pos.x},${pos.y},${pos.z}`;
    if (visited.has(key)) continue;
    visited.add(key);

    if (bot.entity.position.distanceTo(pos) > 4.2) {
      try {
        await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3));
      } catch {
        continue;
      }
    }

    if (!bot?.entity) break;
    const block = bot.blockAt(pos);
    if (!block) continue;

    let container;
    try {
      container = await bot.openContainer(block);
      scanned++;
      const existingTypes = new Set(container.containerItems().map((i) => i.type));
      const toDeposit = bot.inventory
        .items()
        .filter((i) => existingTypes.has(i.type) && !KEEP_ITEMS_RE.test(i.name));

      for (const item of toDeposit) {
        if (!bot?.entity) break;
        try {
          await container.deposit(item.type, null, item.count);
          movedCount += item.count;
          await randDelay(150, 280);
        } catch {}
      }
      container.close();
      await randDelay(250, 420);
    } catch {
      if (container) {
        try { container.close(); } catch {}
      }
    }
  }

  await equipPlayerHead();
  await equipBestArmor();
  return `Checked ${scanned} chest(s) and deposited ${movedCount} matching item(s).`;
}

// ---------------- Sleep Helper (with cooldown) ----------------
async function trySleep(isAuto = false) {
  if (!bot?.entity) return 'Bot is offline.';
  if (isInCombat()) return `Cannot sleep while in combat (${getCombatRemainingSec().toFixed(1)}s left).`;
  if (isFighting) return 'Cannot sleep while fighting.';
  if (bot.isSleeping) return 'Already sleeping.';
  if (isTryingToSleep) return 'Already walking to a bed.';

  const t = bot.time.timeOfDay;
  const canSleepTime = (t >= 12542 && t <= 23458) || bot.thunderState > 0;
  if (!canSleepTime) return 'It is not night or a thunderstorm yet.';

  if (isAuto && Date.now() - lastSleepAttempt < 60_000) return '';

  const bedBlock = bot.findBlock({
    matching: (b) => bot.isABed(b),
    maxDistance: 16,
  });

  if (!bedBlock) {
    lastSleepAttempt = Date.now();
    return isAuto ? '' : 'No bed found within 16 blocks.';
  }

  isTryingToSleep = true;
  lastSleepAttempt = Date.now();
  try {
    await bot.pathfinder.goto(new goals.GoalNear(bedBlock.position.x, bedBlock.position.y, bedBlock.position.z, 2));
    await bot.sleep(bedBlock);
    return 'Sleeping now.';
  } catch (err) {
    if (isAuto) console.log('[SLEEP] Auto-sleep skipped:', err.message);
    return `Could not sleep: ${err.message}`;
  } finally {
    isTryingToSleep = false;
  }
}

// ---------------- Home & Sky-Base Helpers (strictly blocked during PvP/Combat) ----------------
function sanitizeHomeName(raw) {
  const cleaned = (raw || '').trim().toLowerCase();
  return /^[a-z0-9_-]{1,24}$/.test(cleaned) ? cleaned : null;
}

function isNearHome(name, radius = 25) {
  const h = state.homes?.[name];
  if (!bot?.entity || !h) return false;
  const dim = bot.game?.dimension;
  if (dim && h.dimension && dim !== h.dimension) return false;
  const p = bot.entity.position;
  return Math.hypot(p.x - h.x, p.y - h.y, p.z - h.z) <= radius;
}

function setSkyBaseSafety(enabled) {
  if (!currentMovements) return;
  configureMovementsForCombat(currentMovements, enabled);
}

function stopMovementForTeleport() {
  if (!bot) return;
  stopCombat();
  bot.pathfinder.setGoal(null);
  try { bot.collectBlock.cancelTask(); } catch {}
  bot.clearControlStates();
  resetMoveCache();
}

async function captureServerMessagesWhile(fn) {
  const replies = [];
  const onMsg = (msg, position) => {
    if (isLikelyPlayerChat(msg, position)) return;
    const clean = (msg || '').trim();
    if (clean) replies.push(clean);
  };
  bot.on('messagestr', onMsg);
  try {
    await fn();
  } finally {
    if (bot) bot.removeListener('messagestr', onMsg);
  }
  return replies.slice(0, 5);
}

async function setHomeOnServer(rawName) {
  const name = sanitizeHomeName(rawName);
  if (!name) return 'Usage: `!sethome base` (single word, no spaces or brackets).';
  if (!bot?.entity) return 'Bot is offline.';
  if (isFighting || isInCombat()) {
    return 'Cannot run `/sethome` during PvP or while combat-tagged.';
  }

  busy = true;
  try {
    stopMovementForTeleport();
    if (bot.isSleeping) {
      await bot.wake().catch(() => {});
      await sleep(300);
    }

    const prev = state.homes[name];
    const pos = bot.entity.position.floored();
    const dim = bot.game?.dimension || 'unknown';

    const replies = await captureServerMessagesWhile(async () => {
      await randDelay(250, 600);
      if (bot) bot.chat(`/sethome ${name}`);
      await sleep(2200);
    });

    const joined = replies.join(' ').toLowerCase();
    const looksFailed =
      joined.includes('cannot') ||
      joined.includes("can't") ||
      joined.includes('maximum') ||
      joined.includes('limit') ||
      joined.includes('permission') ||
      joined.includes('unknown command') ||
      joined.includes('denied') ||
      joined.includes('error') ||
      joined.includes('please wait');

    if (!looksFailed) {
      state.homes[name] = { x: pos.x, y: pos.y, z: pos.z, dimension: dim };
      saveState(state);
      if (name === cfg.skyHome) setSkyBaseSafety(true);
    }

    const prevNote = prev ? ` (replaced ${prev.x}, ${prev.y}, ${prev.z})` : '';
    const serverNote = replies.length ? `\nServer: \`${replies.join(' | ')}\`` : '';
    return looksFailed
      ? `Server may have rejected \`/sethome ${name}\`.${serverNote}`
      : `Sent \`/sethome ${name}\` at (${pos.x}, ${pos.y}, ${pos.z})${prevNote}.${serverNote}`;
  } finally {
    busy = false;
  }
}

async function goToHome(rawName, timeoutMs = 12000) {
  const name = sanitizeHomeName(rawName);
  if (!name) return 'Usage: `!home base` (single word, no spaces or brackets).';
  if (!bot?.entity) return 'Bot is offline.';

  if (isFighting || isInCombat()) {
    const reason = isInCombat() ? `combat-tagged (${getCombatRemainingSec().toFixed(1)}s left)` : 'actively fighting';
    return `Refused \`/home ${name}\` — bot is ${reason} and will not return home during PvP (even if out of food or low HP).`;
  }

  busy = true;
  try {
    if (bot.isSleeping) {
      await bot.wake().catch(() => {});
      await sleep(300);
    }

    stopMovementForTeleport();

    const startPos = bot.entity.position.clone();
    const startDim = bot.game?.dimension;
    let teleported = false;

    const replies = await captureServerMessagesWhile(async () => {
      await randDelay(250, 600);
      if (bot) bot.chat(`/home ${name}`);

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(250);
        if (!bot?.entity) break;
        const dimChanged = bot.game?.dimension !== startDim;
        const dist = bot.entity.position.distanceTo(startPos);
        if (dimChanged || dist > 8) {
          await sleep(400);
          teleported = true;
          break;
        }
      }
    });

    const joined = replies.join(' ').toLowerCase();
    const serverNote = replies.length ? `\nServer: \`${replies.join(' | ')}\`` : '';

    if (!teleported && (joined.includes('in combat') || joined.includes('combat tag'))) {
      const secMatch = joined.match(/(\d+(?:\.\d+)?)\s*(?:s|sec|second)/);
      const waitSecs = secMatch ? Math.ceil(Number(secMatch[1])) + 1 : 6;
      tagCombat('server rejected /home', waitSecs);
      return `Server blocked \`/home ${name}\` due to combat. Not queued — bot will stay out of home until you re-run it after combat.${serverNote}`;
    }

    if (teleported && bot?.entity) {
      const p = bot.entity.position.floored();
      if (name === cfg.skyHome) setSkyBaseSafety(true);
      else if (name === cfg.groundHome) setSkyBaseSafety(false);
      return `Teleported to \`${name}\` at (${p.x}, ${p.y}, ${p.z}).${serverNote}`;
    }

    if (isNearHome(name, 8)) {
      return `Already near \`${name}\` (under 8 blocks away).${serverNote}`;
    }
    return `No teleport detected for \`/home ${name}\` within ${timeoutMs / 1000}s.${serverNote}`;
  } finally {
    busy = false;
  }
}

// ---------------- Mining Block Resolver ----------------
function resolveMineBlockIds(blockName) {
  const byName = bot.registry.blocksByName;
  const ids = [];
  if (byName[blockName]) ids.push(byName[blockName].id);
  if (!blockName.startsWith('deepslate_') && byName[`deepslate_${blockName}`]) {
    ids.push(byName[`deepslate_${blockName}`].id);
  }
  return ids;
}

// ---------------- Human-Like Idle Head Movement ----------------
function startIdleBehavior() {
  if (idleTimer) clearInterval(idleTimer);
  idleTimer = setInterval(() => {
    if (!bot || !authDone || busy || isFighting || isEating || isTryingToSleep || bot.isSleeping || !bot.entity) return;
    if (Math.random() < 0.45) {
      const yaw = bot.entity.yaw + rand(-1.2, 1.2);
      const pitch = Math.max(-0.5, Math.min(0.5, rand(-0.3, 0.3)));
      bot.look(yaw, pitch, false).catch(() => {});
    }
  }, 9000);
}

// ---------------- Combat-Tag Post-Expiry Monitor (NO auto-home) ----------------
function startCombatMonitor() {
  if (combatMonitorInterval) clearInterval(combatMonitorInterval);
  combatMonitorInterval = setInterval(() => {
    if (!bot?.entity || !authDone) return;
    const now = Date.now();

    for (const [id, ts] of entitySwingMap.entries()) {
      if (now - ts > 3000) entitySwingMap.delete(id);
    }

    if (isInCombat() || isFighting || now < combatSafeAfter) return;

    if (pendingManualLogout && !busy && !manualHoldOffline) {
      pendingManualLogout = false;
      notify('Combat tag cleared — disconnecting now (auto-rejoin paused).');
      disconnectBot(true);
      return;
    }

    if (pendingScheduledLogout && !busy && !forceStayOnline && !manualHoldOffline) {
      pendingScheduledLogout = false;
      notify('Combat tag cleared — taking delayed scheduled break now.');
      disconnectBot(false);
      scheduleReconnectAfterBreak();
    }
  }, 500);
}

// ---------------- Start Mineflayer Bot ----------------
function startBot() {
  if (bot) return;

  manualHoldOffline = false;
  pendingScheduledLogout = false;
  pendingManualLogout = false;
  combatUntil = 0;
  combatSafeAfter = 0;
  entitySwingMap.clear();
  authDone = false;
  authSwitchedMode = false;
  authAttemptsSent = 0;
  authChatForwarded = 0;
  authFailedPause = false;
  pendingAuthMode = null;
  lastAuthSent = 0;
  busy = false;
  isEating = false;
  isEquippingArmor = false;
  combatEquipBusy = false;
  combatUsingUtility = false;
  combatBlocking = false;
  combatTarget = null;
  combatRetreating = false;
  isFighting = false;
  isTryingToSleep = false;
  lastSleepAttempt = 0;
  combatLastHurtAt = 0;
  combatTotemCount = 0;
  combatLastTotemPopAt = 0;
  resetCombatFlags();
  resetMoveCache();

  console.log(`[MC] Connecting to ${cfg.host}:${cfg.port} as ${cfg.username} (v${cfg.version})...`);

  const instance = mineflayer.createBot({
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    version: cfg.version,
    auth: cfg.auth,
    checkTimeoutInterval: 60000,
  });

  bot = instance;
  instance.loadPlugin(pathfinder);
  instance.loadPlugin(tool);
  instance.loadPlugin(collectBlock);

  instance._client.on('show_dialog', (packet) => {
    handleShowDialog(instance, packet);
  });

  instance.on('path_update', (results) => {
    if (bot !== instance || !combatPathActive) return;
    if (results?.status === 'noPath' || results?.status === 'timeout') {
      combatPathFailedAt = Date.now();
      stopLivePathFollow();
      if (combatTarget && instance.entity) {
        combatDetourDir = chooseClearDetourSide(instance.entity.position, combatTarget.position);
        combatDetourUntil = Date.now() + Math.floor(rand(650, 950));
      }
      console.log(`[COMBAT] Pathfinder status=${results.status} — switching to detour.`);
    }
  });

  instance.on('goal_reached', () => {
    if (bot === instance && combatPathActive) {
      combatPathActive = false;
    }
  });

  instance._client.on('entity_status', (packet) => {
    if (bot !== instance || !instance.entity) return;
    if (packet?.entityId === instance.entity.id && packet?.entityStatus === 35) {
      const now = Date.now();
      const mySession = combatSessionId;
      if (isFighting) {
        const profile = getPvpProfile();
        const reactMs = Math.floor(rand(profile.totemReactMinMs, profile.totemReactMaxMs));
        if (combatTotemTimer) clearTimeout(combatTotemTimer);
        combatTotemTimer = setTimeout(() => {
          combatTotemTimer = null;
          if (bot === instance && isFighting && mySession === combatSessionId) {
            maintainCombatOffhand(getPvpProfile(), true).catch(() => {});
          }
        }, reactMs);
        console.log(`[COMBAT] Totem pop packet (status 35) — re-equipping in ${reactMs}ms.`);
        if (pvpMode === 'technoblade' && now - combatLastTotemPopAt > 1500) {
          combatLastTotemPopAt = now;
          const approxLeft = Math.max(0, countItemInInvAndOffhand('totem_of_undying') - 1);
          combatTotemCount = approxLeft;
          notify(`Totem popped! Swapping backup totem (remaining: **${approxLeft}**).`);
        }
      }
    }
  });

  instance.on('physicsTick', () => {
    if (bot === instance && isFighting) {
      runCombatTick();
    }
  });

  instance.on('entitySwingArm', (entity) => {
    if (bot === instance && entity?.id) {
      entitySwingMap.set(entity.id, Date.now());
    }
  });

  instance.on('death', () => {
    if (bot !== instance) return;
    stopCombat(true);
    clearCombatTag('died');
    notify('Bot died in combat — cleared combat tag.');
  });

  instance.on('respawn', async () => {
    if (bot !== instance) return;
    await sleep(800);
    if (bot !== instance || !instance.entity) return;
    await equipPlayerHead();
    await equipBestArmor();
  });

  instance.on('entityHurt', async (entity) => {
    if (bot !== instance || !instance.entity || entity.id !== instance.entity.id) return;
    if (!authDone) return;

    const now = Date.now();
    combatLastHurtAt = now;
    if (isFighting) {
      combatTakenStreak += 1;
      combatComboHits = 0;
    }

    const myPos = instance.entity.position;
    const nearbyPlayer = instance.nearestEntity(
      (e) =>
        e.type === 'player' &&
        e.id !== instance.entity.id &&
        e.position.distanceTo(myPos) <= 6.2 &&
        (now - (entitySwingMap.get(e.id) || 0) < 900 || e.position.distanceTo(myPos) <= 4.2)
    );

    const nearbyHostile = instance.nearestEntity(
      (e) =>
        (e.type === 'hostile' || e.type === 'mob') &&
        e.position.distanceTo(myPos) <= 5.2 &&
        (now - (entitySwingMap.get(e.id) || 0) < 900 || e.position.distanceTo(myPos) <= 3.8)
    );

    if (nearbyPlayer) {
      tagCombat(`hit by ${nearbyPlayer.username}`, null, false);
    } else if (nearbyHostile && cfg.combatTagMobs) {
      tagCombat(`hit by ${nearbyHostile.name}`, null, false);
    }

    if (!autoDefend || isFighting || now - combatLastDefendTrigger < 1200) return;

    const attacker = nearbyPlayer || nearbyHostile;
    if (!attacker) return;
    if (
      attacker.type === 'player' &&
      cfg.ownerMc &&
      (attacker.username || '').toLowerCase() === cfg.ownerMc.toLowerCase()
    ) {
      return;
    }

    combatLastDefendTrigger = now;
    await randDelay(pvpMode === 'technoblade' ? 140 : 230, pvpMode === 'technoblade' ? 260 : 450);
    if (bot === instance && instance.entity && authDone && !isFighting && attacker.isValid) {
      startCombat(attacker, false);
      notify(`Under attack by \`${attacker.username || attacker.name}\` — defending (${pvpMode} mode).`);
    }
  });

  instance.on('actionBar', (jsonMsg) => {
    if (bot !== instance) return;
    inspectTextForCombatTag(extractText(jsonMsg));
  });

  instance.on('bossBarCreated', (bar) => {
    if (bot !== instance) return;
    try { inspectTextForCombatTag(extractText(bar?.title)); } catch {}
  });

  instance.on('bossBarUpdated', (bar) => {
    if (bot !== instance) return;
    try { inspectTextForCombatTag(extractText(bar?.title)); } catch {}
  });

  instance.once('spawn', async () => {
    if (bot !== instance || !instance.entity) return;

    const movements = new Movements(instance);
    currentMovements = movements;
    configureMovementsForCombat(movements, isNearHome(cfg.skyHome, 25));
    instance.pathfinder.setMovements(movements);

    if (spawnAuthTimer) clearTimeout(spawnAuthTimer);
    spawnAuthTimer = setTimeout(() => {
      if (bot === instance && !authDone && authAttemptsSent === 0) {
        sendAuthCommand(instance);
      }
    }, 3500);

    await randDelay(1000, 2200);
    if (bot !== instance || !instance.entity) return;

    const hasHead = await equipPlayerHead();
    await equipBestArmor();
    startIdleBehavior();
    startCombatMonitor();
    if (eatInterval) clearInterval(eatInterval);
    eatInterval = setInterval(checkAutoEat, 2500);
    scheduleNextSession();

    const pos = instance.entity.position.floored();
    const safety = isNearHome(cfg.skyHome, 25) ? 'ON (sky base)' : 'OFF';
    notify(
      `Online at (${pos.x}, ${pos.y}, ${pos.z}) | HP: ${instance.health} | Food: ${instance.food} | ` +
        `Reg: ${isUserRegistered() ? 'yes' : 'no'} | PvP: ${pvpMode} | Crits: ${combatAllowCrits ? 'on' : 'off'} | ` +
        `Player head: ${hasHead ? 'EQUIPPED' : 'MISSING — drop me a player_head'} | Sky safety: ${safety}`
    );
  });

  instance.on('playerCollect', async (collector) => {
    if (bot === instance && collector?.username === instance.username) {
      await sleep(400);
      if (bot !== instance || !instance.entity) return;
      await equipPlayerHead();
      if (!isFighting) await equipBestArmor();
    }
  });

  instance.on('time', () => {
    if (
      bot === instance &&
      autoSleep &&
      authDone &&
      !isInCombat() &&
      !busy &&
      !isFighting &&
      !isEating &&
      !instance.isSleeping &&
      !isTryingToSleep
    ) {
      const t = instance.time.timeOfDay;
      if ((t >= 12542 && t <= 23458) || instance.thunderState > 0) {
        trySleep(true);
      }
    }
  });

  instance.on('messagestr', async (msg, position) => {
    if (bot !== instance) return;
    const clean = (msg || '').trim();
    if (clean) {
      console.log(`[CHAT:${position}] ${clean}`);
    }
    if (isLikelyPlayerChat(clean, position)) return;

    inspectTextForCombatTag(clean);
    const lower = clean.toLowerCase();

    if (
      !authDone &&
      authChatForwarded < 5 &&
      (lower.includes('login') ||
        lower.includes('register') ||
        lower.includes('password') ||
        lower.includes('captcha') ||
        lower.includes('usage') ||
        lower.includes('invalid') ||
        lower.includes('error') ||
        lower.includes('authenticated'))
    ) {
      authChatForwarded += 1;
      notify(`Server: \`${clean}\``);
    }

    if (
      !authDone &&
      (lower.includes('successfully registered') ||
        lower.includes('registered successfully') ||
        lower.includes('registration successful') ||
        lower.includes('successful registration') ||
        lower.includes('successfully logged in') ||
        lower.includes('logged in successfully') ||
        lower.includes('login successful') ||
        lower.includes('successful login') ||
        lower.includes('you are now logged in') ||
        lower.includes('you have been logged in') ||
        lower.includes('already logged in') ||
        lower.includes('automatically logged in') ||
        lower.includes('now authenticated') ||
        lower.includes('logged in!') ||
        lower.includes('account created') ||
        lower.includes('welcome back'))
    ) {
      authDone = true;
      markRegistered(true);
      if (spawnAuthTimer) {
        clearTimeout(spawnAuthTimer);
        spawnAuthTimer = null;
      }
      await sleep(500);
      if (bot !== instance || !instance.entity) return;
      await equipPlayerHead();
      await equipBestArmor();
      notify('Authenticated and ready to play.');
      return;
    }

    if (
      !authDone &&
      (lower.includes('wrong password') ||
        lower.includes('incorrect password') ||
        lower.includes('invalid password') ||
        lower.includes('unsafe password') ||
        lower.includes('password must') ||
        lower.includes('passwords do not match') ||
        lower.includes('password is too short') ||
        lower.includes('too many login attempts'))
    ) {
      authFailedPause = true;
      manualHoldOffline = true;
      notify(`Auth stopped: \`${clean}\`. Fix \`BOT_PASSWORD\`, restart, or send \`!join\`.`);
      return;
    }

    if (
      !authDone &&
      !authSwitchedMode &&
      (lower.includes('already registered') || lower.includes('already have an account'))
    ) {
      authSwitchedMode = true;
      markRegistered(true);
      await randDelay(1800, 3000);
      if (bot === instance && !authDone && !authFailedPause) {
        lastAuthSent = 0;
        sendAuthCommand(instance, 'login', true);
      }
      return;
    }

    if (
      !authDone &&
      !authSwitchedMode &&
      (lower.includes('not registered') ||
        lower.includes("isn't registered") ||
        lower.includes('isnt registered') ||
        lower.includes('is not registered') ||
        lower.includes('not been registered') ||
        lower.includes('register first') ||
        lower.includes('need to register'))
    ) {
      authSwitchedMode = true;
      markRegistered(false);
      await randDelay(1800, 3000);
      if (bot === instance && !authDone && !authFailedPause) {
        lastAuthSent = 0;
        sendAuthCommand(instance, 'register', true);
      }
      return;
    }

    if (!authDone && authAttemptsSent === 0 && !authFailedPause) {
      if (lower.includes('/login') || lower.includes('please login')) {
        if (spawnAuthTimer) {
          clearTimeout(spawnAuthTimer);
          spawnAuthTimer = null;
        }
        await randDelay(1500, 2500);
        if (bot === instance && !authDone) sendAuthCommand(instance, 'login');
      } else if (
        !isUserRegistered() &&
        (lower.includes('/register') || lower.includes('please register'))
      ) {
        if (spawnAuthTimer) {
          clearTimeout(spawnAuthTimer);
          spawnAuthTimer = null;
        }
        await randDelay(1500, 2500);
        if (bot === instance && !authDone) sendAuthCommand(instance, 'register');
      }
    }

    if (
      authDone &&
      !isFighting &&
      !isInCombat() &&
      cfg.ownerMc &&
      lower.includes(cfg.ownerMc.toLowerCase()) &&
      (lower.includes('has requested to teleport') ||
        lower.includes('wants to teleport') ||
        lower.includes('sent you a teleport request'))
    ) {
      await randDelay(1500, 3200);
      if (bot === instance && !isFighting && !isInCombat()) {
        instance.chat('/tpaccept');
        notify(`Accepted TPA request from ${cfg.ownerMc}.`);
      }
    }
  });

  instance.on('kicked', (reason) => {
    if (bot !== instance) return;
    const readable = extractText(reason);
    const lower = readable.toLowerCase();
    console.log('[MC] Kicked:', readable);
    notify(`Kicked: \`${readable}\``);

    if (
      lower.includes('banned') ||
      lower.includes('wrong password') ||
      lower.includes('already online') ||
      lower.includes('invalid username')
    ) {
      manualHoldOffline = true;
      notify('Auto-reconnect paused because of the kick reason above. Send `!join` when ready.');
    }
  });

  instance.on('error', (err) => {
    if (bot !== instance) return;
    console.log('[MC] Error:', err.message);
  });

  instance.on('end', (reason) => {
    console.log('[MC] Disconnected:', reason);
    if (bot !== instance) return;
    stopCombat(true);
    bot = null;
    currentMovements = null;
    busy = false;
    isEating = false;
    isEquippingArmor = false;
    combatEquipBusy = false;
    combatUsingUtility = false;
    isTryingToSleep = false;
    combatUntil = 0;
    pendingScheduledLogout = false;
    pendingManualLogout = false;
    clearTimers();

    if (!manualHoldOffline) {
      const waitMs = Math.floor(rand(45_000, 75_000));
      console.log(`[MC] Reconnecting in ${(waitMs / 1000).toFixed(0)}s...`);
      reconnectTimer = setTimeout(() => {
        if (!manualHoldOffline && (isWithinActiveHours() || forceStayOnline)) {
          startBot();
        } else {
          scheduleReconnectAfterBreak();
        }
      }, waitMs);
    }
  });
}

// ---------------- Discord Command Handler ----------------
discord.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (message.author.id !== cfg.discordOwnerId) return;
  if (!message.content.startsWith('!')) return;

  discordChannel = message.channel;
  const parts = message.content.slice(1).trim().split(/\s+/);
  const cmd = (parts.shift() || '').toLowerCase();
  const reply = (txt) => message.reply(txt.slice(0, 1900)).catch(() => {});

  if (cmd === 'join') {
    if (bot) return reply('Already online.');
    startBot();
    return reply('Connecting to server...');
  }

  if (cmd === 'leave') {
    const force = parts[0] === 'force';
    if (!force && bot && (isFighting || isInCombat())) {
      pendingManualLogout = true;
      pendingScheduledLogout = false;
      return reply(
        `In combat (${getCombatRemainingSec().toFixed(1)}s left) — disconnect delayed until fight & tag clear. Send \`!leave force\` to disconnect immediately.`
      );
    }
    disconnectBot(true);
    return reply('Disconnected and paused auto-rejoin. Send `!join` to reconnect.');
  }

  if (cmd === 'stay') {
    forceStayOnline = !forceStayOnline;
    if (forceStayOnline) {
      pendingScheduledLogout = false;
      pendingManualLogout = false;
      if (sessionTimer) {
        clearTimeout(sessionTimer);
        sessionTimer = null;
      }
    } else if (bot) {
      scheduleNextSession();
    }
    return reply(`Force stay online: **${forceStayOnline ? 'ON' : 'OFF'}**.`);
  }

  if (cmd === 'status') {
    if (!bot || !bot.entity) {
      return reply(`Currently **offline**. Reg: ${isUserRegistered() ? 'yes' : 'no'}`);
    }
    const p = bot.entity.position.floored();
    const head = bot.inventory.slots[5]?.name || 'none';
    const off = bot.inventory.slots[45]?.name || 'none';
    const totems = countItemInInvAndOffhand('totem_of_undying');
    const gapples =
      countItemInInvAndOffhand('golden_apple') + countItemInInvAndOffhand('enchanted_golden_apple');
    const pearls = countItemInInvAndOffhand('ender_pearl');
    const healPots = countPotions('healing');
    const fireResPots = countPotions('fire_resistance');
    const water = countItemInInvAndOffhand('water_bucket');
    const lava = countItemInInvAndOffhand('lava_bucket');
    const milk = countItemInInvAndOffhand('milk_bucket');
    const obs = countItemInInvAndOffhand('obsidian') + countItemInInvAndOffhand('crying_obsidian');
    const blocks = countScaffoldBlocks();
    const combatStr = isFighting
      ? `FIGHTING${isInCombat() ? ` (${getCombatRemainingSec().toFixed(1)}s tag)` : ''}`
      : isInCombat()
        ? `TAGGED (${getCombatRemainingSec().toFixed(1)}s)`
        : 'clear';
    return reply(
      `Pos: (${p.x}, ${p.y}, ${p.z}) | HP: ${bot.health} | Food: ${bot.food} | Helmet: \`${head}\` | Offhand: \`${off}\` | ` +
        `Totems: ${totems} | Gapples: ${gapples} | Pearls: ${pearls} | HealPots: ${healPots} | FireRes: ${fireResPots} | ` +
        `Water: ${water} | Lava: ${lava} | Milk: ${milk} | Obs: ${obs} | Blocks: ${blocks} | ` +
        `Auth: ${authDone ? 'done' : 'pending'} | Combat: ${combatStr} | PvP: ${pvpMode} | Crits: ${combatAllowCrits ? 'on' : 'off'}`
    );
  }

  if (cmd === 'resetauth') {
    markRegistered(false);
    return reply(`Cleared registered status for \`${cfg.username}\`. Next join will run \`/register\` once.`);
  }

  if (cmd === 'pvpmode') {
    const raw = (parts[0] || '').toLowerCase();
    if (!['legit', 'aggressive', 'aggro', 'technoblade', 'techno'].includes(raw)) {
      return reply(
        `Current mode: **${pvpMode}**. Usage: \`!pvpmode legit\`, \`!pvpmode aggressive\`, or \`!pvpmode technoblade\`.`
      );
    }
    pvpMode = normalizePvpMode(raw);
    combatLastOffhandCheck = 0;
    combatLastWeaponCheck = 0;
    combatHealReset = false;
    combatRetreating = false;
    return reply(
      pvpMode === 'technoblade'
        ? 'PvP mode set to **technoblade** (offensive lava bucket + scoop-back, hazard/blast/cobweb/debuff counters, smooth tracking, tree detour, anti-pillar, axe shield-breaks, stays in PvP).'
        : `PvP mode set to **${pvpMode}**.`
    );
  }

  if (cmd === 'crits') {
    const next = (parts[0] || '').toLowerCase();
    if (next !== 'on' && next !== 'off') {
      return reply(`Jump-crits: **${combatAllowCrits ? 'ON' : 'OFF'}**. Usage: \`!crits on\` or \`!crits off\`.`);
    }
    combatAllowCrits = next === 'on';
    combatCritJumpActive = false;
    combatJumpHoldUntil = 0;
    return reply(`Jump-crits set to **${combatAllowCrits ? 'ON' : 'OFF'}**.`);
  }

  if (cmd === 'autodefend') {
    autoDefend = parts[0] !== 'off';
    return reply(`Auto-defend: **${autoDefend ? 'ON' : 'OFF'}**.`);
  }

  if (cmd === 'homes') {
    const entries = Object.entries(state.homes);
    if (!entries.length) {
      return reply('No homes saved locally yet. Send `!sethome base` and `!sethome ground`.');
    }
    const lines = entries.map(([n, h]) => `• \`${n}\`: (${h.x}, ${h.y}, ${h.z}) — ${h.dimension}`);
    return reply(`**Saved Homes:**\n${lines.join('\n')}`);
  }

  if (cmd === 'forgethome') {
    const name = sanitizeHomeName(parts[0]);
    if (!name || !state.homes[name]) return reply('Usage: `!forgethome ground`');
    delete state.homes[name];
    saveState(state);
    return reply(`Removed \`${name}\` from local \`state.json\` (server home untouched).`);
  }

  if (cmd === 'help') {
    return reply(
      [
        '**Private Bot Commands (do not type brackets):**',
        '`!status` • `!join` • `!leave` (or `!leave force`) • `!stay` • `!inv`',
        '`!register` • `!login` • `!resetauth`',
        '`!follow` or `!follow Steve` • `!goto 100 64 -50` • `!stop`',
        '`!kill Steve` or `!kill zombie` • `!retreat` • `!pvpmode legit` / `!pvpmode aggressive` / `!pvpmode technoblade` • `!crits on` / `!crits off` • `!autodefend on` / `!autodefend off`',
        '`!mine iron_ore 8` (add `--force` near sky base) • `!sleep` • `!autosleep on` / `!autosleep off` • `!sort` • `!wearhead` • `!weararmor`',
        '`!sethome base` • `!sethome ground` • `!home base` • `!home ground` • `!base` • `!ground` • `!homes` • `!forgethome ground` • `!dig on` / `!dig off`',
        '`!tpa` or `!tpa Steve` • `!tpaccept` • `!raw /list`',
        '*(Auto-counters active: offensive lava bucket + scoop-back, lava/fire water + Fire Res, cobweb wash/cut, crystal/anchor blast cover + Blast Prot swap, honey/milk debuff cleanse. `/home` stays blocked during PvP.)*',
      ].join('\n')
    );
  }

  if (!bot || !bot.entity) return reply('Bot is offline. Send `!join` first.');

  if (cmd === 'register') {
    if (!cfg.password) return reply('Set `BOT_PASSWORD` in `.env` first.');
    authFailedPause = false;
    manualHoldOffline = false;
    lastAuthSent = Date.now();
    const regCmd = cfg.registerConfirm
      ? `/register ${cfg.password} ${cfg.password}`
      : `/register ${cfg.password}`;
    bot.chat(regCmd);
    return reply('Sent `/register` — waiting for server confirmation before saving to `state.json`.');
  }

  if (cmd === 'login') {
    if (!cfg.password) return reply('Set `BOT_PASSWORD` in `.env` first.');
    authFailedPause = false;
    manualHoldOffline = false;
    lastAuthSent = Date.now();
    bot.chat(`/login ${cfg.password}`);
    return reply('Sent `/login` using `BOT_PASSWORD` from `.env`.');
  }

  if (cmd === 'stop') {
    busy = false;
    stopMovementForTeleport();
    return reply('Stopped all active tasks.');
  }

  if (cmd === 'retreat') {
    if (!combatTarget) {
      const threat = bot.nearestEntity(
        (e) =>
          (e.type === 'player' || e.type === 'hostile') &&
          e.id !== bot.entity.id &&
          e.position.distanceTo(bot.entity.position) < 20
      );
      if (!threat) return reply('No nearby threat to retreat from.');
      startCombat(threat, true);
    } else {
      combatRetreating = true;
    }
    return reply(
      `Manual retreat active (will not run \`/home\`; combat tag: ${isInCombat() ? getCombatRemainingSec().toFixed(1) + 's left' : 'clear'}).`
    );
  }

  if (cmd === 'follow') {
    const targetName = parts[0] || cfg.ownerMc;
    const target = bot.players[targetName]?.entity;
    if (!target) return reply(`Cannot see player \`${targetName}\` nearby.`);
    stopMovementForTeleport();
    busy = true;
    bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
    return reply(`Following \`${targetName}\`. Send \`!stop\` to stop.`);
  }

  if (cmd === 'goto') {
    const [x, y, z] = parts.map(Number);
    if ([x, y, z].some(Number.isNaN)) return reply('Usage: `!goto 100 64 -50`');
    stopMovementForTeleport();
    busy = true;
    reply(`Walking to (${x}, ${y}, ${z})...`);
    try {
      await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 1));
      reply(`Arrived near (${x}, ${y}, ${z}).`);
    } catch (e) {
      reply(`Path failed: ${e.message}`);
    } finally {
      busy = false;
    }
    return;
  }

  if (cmd === 'mine') {
    const forceMine = parts.includes('--force');
    const cleanParts = parts.filter((p) => p !== '--force');
    if (!forceMine && isNearHome(cfg.skyHome, 25)) {
      return reply(
        `Bot is near sky \`${cfg.skyHome}\`. Run \`!home ${cfg.groundHome}\` first, or add \`--force\` (example: \`!mine cobblestone 8 --force\`).`
      );
    }

    const blockName = (cleanParts[0] || '').toLowerCase();
    const count = Math.min(64, Math.max(1, Number(cleanParts[1] || 8)));
    const matchingIds = resolveMineBlockIds(blockName);
    if (matchingIds.length === 0) return reply(`Unknown block \`${blockName}\`. Example: \`!mine iron_ore 8\``);

    const positions = bot.findBlocks({ matching: matchingIds, maxDistance: 64, count });
    if (positions.length === 0) return reply(`No \`${blockName}\` found within 64 blocks.`);

    stopMovementForTeleport();
    busy = true;
    reply(`Mining ${positions.length} \`${blockName}\`...`);
    try {
      const targets = positions.map((p) => bot.blockAt(p)).filter(Boolean);
      await bot.collectBlock.collect(targets);
      await equipPlayerHead();
      await equipBestArmor();
      reply(`Finished mining \`${blockName}\`.`);
    } catch (e) {
      reply(`Mining stopped: ${e.message}`);
    } finally {
      busy = false;
    }
    return;
  }

  if (cmd === 'kill') {
    const targetName = (parts[0] || '').toLowerCase();
    if (!targetName) return reply('Usage: `!kill zombie` or `!kill Steve`');
    const entity = bot.nearestEntity(
      (e) =>
        e.id !== bot.entity.id &&
        (e.type === 'player' || e.type === 'mob' || e.type === 'hostile' || e.type === 'animal') &&
        ((e.name || '').toLowerCase() === targetName ||
          (e.username || '').toLowerCase() === targetName)
    );
    if (!entity) return reply(`No \`${targetName}\` found nearby.`);
    const maxChase = getPvpProfile().maxChaseDist;
    if (bot.entity.position.distanceTo(entity.position) > maxChase) {
      return reply(`\`${entity.username || entity.name}\` is over ${maxChase} blocks away — move closer first.`);
    }

    stopMovementForTeleport();
    startCombat(entity, false);
    return reply(`Engaging \`${entity.username || entity.name}\` in **${pvpMode}** mode (crits: **${combatAllowCrits ? 'on' : 'off'}**). Will not return home during PvP.`);
  }

  if (cmd === 'sort') {
    stopMovementForTeleport();
    busy = true;
    reply('Checking and sorting nearby chests...');
    try {
      reply(await sortNearbyChests());
    } finally {
      busy = false;
    }
    return;
  }

  if (cmd === 'wearhead') {
    if (isEating) return reply('Bot is eating — try `!wearhead` again in a moment.');
    const ok = await equipPlayerHead();
    return reply(ok ? 'Player head equipped.' : 'No `player_head` found in inventory (or busy equipping).');
  }

  if (cmd === 'weararmor') {
    if (isFighting) return reply('Cannot manually swap armor mid-fight (broken pieces & Blast Prot swap automatically).');
    if (isEating) return reply('Bot is eating — try `!weararmor` again in a moment.');
    const equipped = await equipBestArmor();
    return reply(
      equipped.length
        ? `Equipped: ${equipped.join(', ')} (helmet slot kept for \`player_head\`).`
        : 'Already wearing best available armor (or none found in inventory).'
    );
  }

  if (cmd === 'sleep') {
    const result = await trySleep(false);
    return reply(result || 'Could not start sleeping right now.');
  }

  if (cmd === 'autosleep') {
    autoSleep = parts[0] !== 'off';
    return reply(`Auto-sleep: **${autoSleep ? 'ON' : 'OFF'}**.`);
  }

  if (cmd === 'inv') {
    const items = bot.inventory.items().map((i) => `${i.name} x${i.count}`);
    return reply(items.length ? items.join(', ') : 'Inventory is empty.');
  }

  if (cmd === 'sethome') return reply(await setHomeOnServer(parts[0]));
  if (cmd === 'home') return reply(await goToHome(parts[0]));
  if (cmd === 'base') return reply(await goToHome(cfg.skyHome));
  if (cmd === 'ground') return reply(await goToHome(cfg.groundHome));

  if (cmd === 'dig') {
    const enable = parts[0] !== 'off';
    manualDigOff = !enable;
    setSkyBaseSafety(!enable || isNearHome(cfg.skyHome, 25));
    return reply(`Digging, parkour, and pillaring: **${enable ? 'ON' : 'OFF (sky-base safe)'}**.`);
  }

  if (cmd === 'tpa') {
    if (isFighting || isInCombat()) {
      return reply(`Refused \`/tpa\` — bot is in PvP/combat (${getCombatRemainingSec().toFixed(1)}s left).`);
    }
    const target = parts[0] || cfg.ownerMc;
    if (!target) return reply('Usage: `!tpa Steve`');
    bot.chat(`/tpa ${target}`);
    return reply(`Sent \`/tpa ${target}\`.`);
  }

  if (cmd === 'tpaccept') {
    if (isFighting || isInCombat()) {
      return reply(`Refused \`/tpaccept\` — bot is in PvP/combat (${getCombatRemainingSec().toFixed(1)}s left).`);
    }
    bot.chat('/tpaccept');
    return reply('Sent `/tpaccept`.');
  }

  if (cmd === 'raw') {
    const rawText = message.content.trim().replace(/^!raw\s*/i, '');
    if (!rawText) return reply('Usage: `!raw /list`');
    if ((isFighting || isInCombat()) && /^\/?(?:[a-z0-9_]+:)?(?:home|spawn|warp|tpa|tpaccept|back)\b/i.test(rawText)) {
      return reply(
        `Refused \`${rawText}\` — teleport commands are strictly blocked during PvP/combat.`
      );
    }
    bot.chat(rawText);
    return reply(`Sent \`${rawText}\`.`);
  }
});

discord.once('clientReady', () => {
  console.log(`[DISCORD] Logged in as ${discord.user.tag}`);
  if (!isWithinActiveHours() && cfg.schedulerEnabled && !forceStayOnline) {
    console.log('[SCHED] Outside active hours — waiting to join.');
    scheduleReconnectAfterBreak();
  } else {
    startBot();
  }
});

discord.login(cfg.discordToken).catch((err) => {
  const parts = cfg.discordToken.split('.').length;
  console.error(`[DISCORD] Login failed: ${err.message} (len=${cfg.discordToken.length}, parts=${parts})`);
  process.exit(1);
});
