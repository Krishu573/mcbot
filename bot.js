require('dotenv').config();
const http = require('http');

// Render Web Service HTTP Keep-Alive (must bind 0.0.0.0 early)
const httpPort = Number(process.env.PORT) || 10000;
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(req.url && req.url.startsWith('/ping') ? 'ok' : 'mc-stealth-bot running');
  })
  .listen(httpPort, '0.0.0.0', () => {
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
  pvpMode: (process.env.PVP_MODE || 'legit').trim().toLowerCase() === 'aggressive' ? 'aggressive' : 'legit',
  pvpRetreatHp: Number(process.env.PVP_RETREAT_HP || 6),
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
    const obj = 'type' in val && 'value' in val ? simplifyNbt(val) : val;
    if (typeof obj !== 'object' || obj === null) return extractText(obj);
    const parts = [];
    if (typeof obj.text === 'string') parts.push(obj.text);
    if (obj.translate) parts.push(String(obj.translate));
    if (Array.isArray(obj.with)) parts.push(obj.with.map(extractText).filter(Boolean).join(' '));
    if (Array.isArray(obj.extra)) parts.push(obj.extra.map(extractText).filter(Boolean).join(''));
    return parts.join('').trim() || safeJson(obj);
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
let forceStayOnline = false;
let pendingScheduledLogout = false;
let autoSleep = true;
let autoDefend = cfg.autoDefend;
let pvpMode = cfg.pvpMode;

let isEating = false;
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

// Combat-tag & queued home state
let combatUntil = 0;
let combatSafeAfter = 0;
let lastCombatNotify = 0;
let pendingHome = null;
let entitySwingMap = new Map();

// Pro combat state
let combatTarget = null;
let combatRetreating = false;
let combatTickBusy = false;
let combatLastAttackAt = 0;
let combatNextAttackAt = 0;
let combatWtapUntil = 0;
let combatStrafeDir = Math.random() < 0.5 ? 'left' : 'right';
let combatStrafeSwitchAt = 0;
let combatAimDrift = { x: 0, y: 0, z: 0, nextAt: 0 };
let combatTargetShieldBrokenUntil = 0;
let combatBlocking = false;
let combatBlockStartedAt = 0;
let combatLastOffhandCheck = 0;
let combatLastWeaponCheck = 0;
let combatWantAxeUntil = 0;
let combatLastDefendTrigger = 0;
let combatLastHealAttempt = 0;
let combatLostSightAt = 0;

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

  // Tag expired announcements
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

  // Active tag announcements / actionbars / bossbars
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

  // Parse countdown like "12s", "12.4s", or "12 seconds"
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
  sessionTimer = reconnectTimer = idleTimer = eatInterval = combatMonitorInterval = spawnAuthTimer = null;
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
      notify(`Scheduled break delayed — still in combat (${getCombatRemainingSec().toFixed(1)}s left). Will disconnect once safe.`);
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
  pendingHome = null;
  stopCombat();
  clearTimers();
  busy = false;
  isEating = false;
  isEquippingArmor = false;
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
  /(_head|_skull|carved_pumpkin|sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots|shield|bow|crossbow|arrow|totem|cooked_|bread|apple|carrot|potato|steak|porkchop|mutton|chicken|salmon|cod|berries|golden_)/;

async function equipPlayerHead() {
  if (!bot) return false;
  const equipped = bot.inventory.slots[5]; // Helmet slot — never replaced by combat gear
  if (equipped && equipped.name === 'player_head') return true;

  const head = bot.inventory.items().find((i) => i.name === 'player_head');
  if (!head) return false;

  try {
    await bot.equip(head, 'head');
    console.log('[STEALTH] Equipped player_head (hidden from Locator Bar).');
    return true;
  } catch (err) {
    console.log('[STEALTH] Could not equip player_head:', err.message);
    return false;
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

let isEquippingArmor = false;

function getArmorScore(item, suffix) {
  if (!item || !item.name || !item.name.endsWith(suffix)) return 0;
  const tier = item.name.slice(0, -suffix.length);
  let score = ARMOR_TIER_SCORE[tier] || 50;

  if (Array.isArray(item.enchants)) {
    for (const e of item.enchants) {
      const n = String(e.name || '').toLowerCase();
      const lvl = Number(e.lvl || 0);
      if (n === 'protection') score += lvl * 12;
      else if (n === 'unbreaking' || n === 'mending') score += lvl * 2;
    }
  }
  return score;
}

async function equipBestArmor() {
  if (!bot || isEating || isEquippingArmor) return [];
  isEquippingArmor = true;
  const equippedNow = [];

  try {
    for (const { slotIndex, dest, suffix } of ARMOR_SLOTS) {
      const current = bot.inventory.slots[slotIndex];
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
        await randDelay(150, 300);
      } catch (err) {
        console.log(`[ARMOR] Could not equip ${best.name}:`, err.message);
      }
    }
  } finally {
    isEquippingArmor = false;
  }
  return equippedNow;
}

// ---------------- Auto-Eat & Golden Apples ----------------
const BANNED_FOODS = new Set([
  'rotten_flesh',
  'spider_eye',
  'poisonous_potato',
  'pufferfish',
  'chorus_fruit',
]);

async function eatBestItem(preferGapple = false) {
  if (!bot || isEating || !bot.entity || bot.isSleeping) return false;

  const inv = bot.inventory.items();
  let chosen = null;
  if (preferGapple) {
    chosen =
      inv.find((i) => i.name === 'enchanted_golden_apple') ||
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
  if (combatBlocking) {
    try { bot.deactivateItem(); } catch {}
    combatBlocking = false;
  }
  try {
    await bot.equip(chosen, 'hand');
    await bot.consume();
    console.log(`[EAT] Ate ${chosen.name} (food=${bot.food}, hp=${bot.health})`);
    return true;
  } catch (err) {
    console.log('[EAT] Consume interrupted:', err.message);
    return false;
  } finally {
    isEating = false;
    try { bot.setQuickBarSlot(prevSlot); } catch {}
  }
}

async function checkAutoEat() {
  if (!bot || !authDone || isEating || !bot.entity || bot.isSleeping) return;
  if (isFighting) {
    // Mid-fight: only eat golden apple if HP drops below 12 (handled gently)
    if (bot.health <= 12 && Date.now() - combatLastHealAttempt > 4500) {
      combatLastHealAttempt = Date.now();
      const gap = bot.inventory
        .items()
        .find((i) => i.name === 'golden_apple' || i.name === 'enchanted_golden_apple');
      if (gap) {
        await eatBestItem(true);
      } else if (bot.food <= 14) {
        await eatBestItem(false);
      }
    }
    return;
  }
  if (bot.food >= 16 && bot.health >= 14) return;
  await eatBestItem(false);
}

// ---------------- Pro Combat Engine ----------------
const SWORD_TIERS = [
  'netherite_sword',
  'diamond_sword',
  'iron_sword',
  'stone_sword',
  'golden_sword',
  'wooden_sword',
];
const AXE_TIERS = [
  'netherite_axe',
  'diamond_axe',
  'iron_axe',
  'stone_axe',
  'golden_axe',
  'wooden_axe',
];

function getWeaponCooldownMs(item) {
  const name = item?.name || '';
  if (name.endsWith('_sword')) return 625; // 1.6 attack speed
  if (name === 'wooden_axe' || name === 'stone_axe' || name === 'copper_axe') return 1250; // 0.8
  if (name === 'iron_axe') return 1111; // 0.9
  if (name === 'golden_axe' || name === 'diamond_axe' || name === 'netherite_axe') return 1000; // 1.0
  if (name === 'trident') return 909; // 1.1
  if (name === 'mace') return 1667; // 0.6
  if (name.endsWith('_shovel') || name.endsWith('_pickaxe')) return 1000;
  return 260; // bare hand
}

function getBestItemByOrder(order) {
  if (!bot) return null;
  const inv = bot.inventory.items();
  for (const name of order) {
    const found = inv.find((i) => i.name === name);
    if (found) return found;
  }
  return null;
}

function isTargetBlockingWithShield(entity) {
  if (!entity || entity.type !== 'player') return false;
  // Living entity metadata index 8 bit 0x01 indicates actively using an item (Java 1.21.4)
  const handFlags = entity.metadata?.[8];
  const isUsingItem = typeof handFlags === 'number' && (handFlags & 0x01) !== 0;
  if (!isUsingItem) return false;
  const mainItem = entity.equipment?.[0]?.name || entity.heldItem?.name || '';
  const offItem = entity.equipment?.[1]?.name || '';
  return mainItem === 'shield' || offItem === 'shield';
}

function hasFloorBelow(pos) {
  if (!bot) return true;
  for (let dy = -1; dy >= -3; dy--) {
    const b = bot.blockAt(pos.offset(0, dy, 0));
    if (b && b.boundingBox === 'block') return true;
  }
  return false;
}

function hasLineOfSight(eyePos, targetPos) {
  if (!bot?.world?.raycast) return true;
  try {
    const dir = targetPos.minus(eyePos);
    const dist = dir.norm();
    if (dist < 0.2) return true;
    const hit = bot.world.raycast(eyePos, dir.normalize(), Math.max(0.1, dist - 0.35));
    return !hit;
  } catch {
    return true;
  }
}

async function maintainCombatOffhand() {
  if (!bot || isEating) return;
  const now = Date.now();
  if (now - combatLastOffhandCheck < 900) return;
  combatLastOffhandCheck = now;

  const offhand = bot.inventory.slots[45];
  const inv = bot.inventory.items();
  const totem = cfg.autoTotem ? inv.find((i) => i.name === 'totem_of_undying') : null;
  const shield = inv.find((i) => i.name === 'shield');

  // Prefer Totem of Undying in PvP or when below 16 HP; otherwise Shield
  const shouldTotem =
    Boolean(totem) &&
    ((combatTarget && combatTarget.type === 'player') || bot.health <= 16);

  try {
    if (shouldTotem && offhand?.name !== 'totem_of_undying') {
      if (combatBlocking) {
        try { bot.deactivateItem(); } catch {}
        combatBlocking = false;
      }
      await bot.equip(totem, 'off-hand');
    } else if (!shouldTotem && shield && offhand?.name !== 'shield' && offhand?.name !== 'totem_of_undying') {
      await bot.equip(shield, 'off-hand');
    }
  } catch {}
}

async function maintainCombatWeapon(target) {
  if (!bot || isEating) return;
  const now = Date.now();
  if (now - combatLastWeaponCheck < 180) return;
  combatLastWeaponCheck = now;

  const bestSword = getBestItemByOrder(SWORD_TIERS);
  const bestAxe = getBestItemByOrder(AXE_TIERS);
  const targetBlocking = isTargetBlockingWithShield(target);

  if (targetBlocking && bestAxe && now > combatTargetShieldBrokenUntil) {
    combatWantAxeUntil = now + 900;
  }

  let desired = bestSword || bestAxe;
  if (now < combatWantAxeUntil && bestAxe) {
    desired = bestAxe;
  }

  if (desired && bot.heldItem?.name !== desired.name) {
    try {
      await bot.equip(desired, 'hand');
      // Human-like tiny delay after swapping weapon
      combatNextAttackAt = Math.max(combatNextAttackAt, now + Math.floor(rand(110, 210)));
    } catch {}
  }
}

function smoothLookToward(targetPos, maxStepDeg) {
  if (!bot?.entity) return 180;
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const dx = targetPos.x - eye.x;
  const dy = targetPos.y - eye.y;
  const dz = targetPos.z - eye.z;
  const horiz = Math.hypot(dx, dz);

  const desiredYaw = Math.atan2(-dx, -dz);
  const desiredPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, Math.atan2(dy, horiz)));

  const dYaw = wrapAngle(desiredYaw - bot.entity.yaw);
  const dPitch = desiredPitch - bot.entity.pitch;
  const maxStepRad = (maxStepDeg * Math.PI) / 180;

  // Ease smoothly with slight mouse-like jitter
  const gain = pvpMode === 'aggressive' ? 0.55 : 0.4;
  const stepYaw = Math.max(-maxStepRad, Math.min(maxStepRad, dYaw * gain)) + rand(-0.006, 0.006);
  const stepPitch = Math.max(-maxStepRad * 0.75, Math.min(maxStepRad * 0.75, dPitch * gain)) + rand(-0.004, 0.004);

  const nextYaw = bot.entity.yaw + stepYaw;
  const nextPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, bot.entity.pitch + stepPitch));
  bot.look(nextYaw, nextPitch, true).catch(() => {});

  const remainingDeg = (Math.hypot(dYaw - stepYaw, dPitch - stepPitch) * 180) / Math.PI;
  return remainingDeg;
}

function setMoveControls(forward, back, left, right, jump, sprint) {
  if (!bot) return;
  bot.setControlState('forward', Boolean(forward));
  bot.setControlState('back', Boolean(back));
  bot.setControlState('left', Boolean(left));
  bot.setControlState('right', Boolean(right));
  bot.setControlState('jump', Boolean(jump));
  bot.setControlState('sprint', Boolean(sprint));
}

function startCombat(target, retreatFirst = false) {
  if (!bot?.entity || !target || !target.isValid) return false;
  if (target.id === bot.entity.id) return false;

  bot.pathfinder.setGoal(null);
  try { bot.collectBlock.cancelTask(); } catch {}

  combatTarget = target;
  combatRetreating = Boolean(retreatFirst);
  isFighting = true;
  busy = true;
  combatLostSightAt = 0;
  combatStrafeSwitchAt = Date.now() + Math.floor(rand(1200, 2600));
  combatNextAttackAt = Date.now() + Math.floor(rand(160, 320));
  console.log(`[COMBAT] Engaging ${target.username || target.name} (mode=${pvpMode}, retreat=${combatRetreating})`);
  return true;
}

function stopCombat() {
  if (combatBlocking && bot) {
    try { bot.deactivateItem(); } catch {}
  }
  combatBlocking = false;
  const wasFighting = isFighting;
  combatTarget = null;
  combatRetreating = false;
  isFighting = false;
  if (wasFighting) busy = false;
  if (bot) {
    bot.clearControlStates();
    equipPlayerHead().catch(() => {});
  }
}

async function runCombatTick() {
  if (!bot || !bot.entity || !isFighting || combatTickBusy) return;
  const target = combatTarget;

  if (!target || !target.isValid) {
    stopCombat();
    notify('Target defeated or lost.');
    return;
  }

  const now = Date.now();
  const botPos = bot.entity.position;
  const eyePos = botPos.offset(0, 1.62, 0);
  const dist = botPos.distanceTo(target.position);

  // Stop chasing if target escapes far away
  if (dist > 30) {
    stopCombat();
    notify('Target ran out of range (>30 blocks) — disengaging.');
    return;
  }

  // Decide whether to retreat (queued /home OR very low HP with no totem/gapple)
  const hasHealOrTotem = bot.inventory
    .items()
    .some((i) => i.name === 'golden_apple' || i.name === 'enchanted_golden_apple' || i.name === 'totem_of_undying');
  if (pendingHome || (target.type === 'player' && bot.health <= cfg.pvpRetreatHp && !hasHealOrTotem)) {
    combatRetreating = true;
  }

  combatTickBusy = true;
  try {
    await maintainCombatOffhand();

    // Update subtle hand aim drift every 0.4–0.9s
    if (now >= combatAimDrift.nextAt) {
      combatAimDrift = {
        x: rand(-0.14, 0.14),
        y: rand(-0.12, 0.16),
        z: rand(-0.14, 0.14),
        nextAt: now + Math.floor(rand(400, 900)),
      };
    }

    // ---- RETREAT MODE (survive until combat tag ends or /home runs) ----
    if (combatRetreating) {
      if (combatBlocking && now - combatBlockStartedAt > 1200) {
        try { bot.deactivateItem(); } catch {}
        combatBlocking = false;
      }

      // Face away from attacker with slight weave
      const awayDx = botPos.x - target.position.x;
      const awayDz = botPos.z - target.position.z;
      const awayPoint = botPos.offset(awayDx * 3, 1.4, awayDz * 3);
      smoothLookToward(awayPoint, pvpMode === 'aggressive' ? 24 : 17);

      const safeForward = hasFloorBelow(
        botPos.offset(
          -Math.sin(bot.entity.yaw) * 1.4,
          0,
          -Math.cos(bot.entity.yaw) * 1.4
        )
      );

      // Jump-sprint away if safe; don't walk off sky base cliff
      const wantJump = safeForward && bot.entity.onGround && !isNearHome(cfg.skyHome, 25) && !isEating;
      setMoveControls(safeForward, false, false, false, wantJump, safeForward && !isEating);

      // Hold shield if enemy gets close while running out of tag
      if (
        !isEating &&
        !combatBlocking &&
        dist < 3.6 &&
        bot.inventory.slots[45]?.name === 'shield'
      ) {
        try {
          bot.activateItem(true);
          combatBlocking = true;
          combatBlockStartedAt = now;
        } catch {}
      }
      return;
    }

    // ---- ENGAGE MODE ----
    await maintainCombatWeapon(target);

    const aimY = (target.height || 1.8) * 0.72 + combatAimDrift.y;
    const aimPoint = target.position.offset(combatAimDrift.x, aimY, combatAimDrift.z);
    const maxTurnDeg = pvpMode === 'aggressive' ? 26 : 18;
    const angleErrDeg = smoothLookToward(aimPoint, maxTurnDeg);

    // Randomize A/D strafe switches every 1.4–3.2s
    if (now >= combatStrafeSwitchAt) {
      combatStrafeDir = combatStrafeDir === 'left' ? 'right' : 'left';
      combatStrafeSwitchAt = now + Math.floor(rand(1400, 3200));
    }

    // Ledge-safety check before strafing (keeps bot from falling off sky base or cliffs)
    const rightVecX = Math.cos(bot.entity.yaw);
    const rightVecZ = -Math.sin(bot.entity.yaw);
    const strafeSign = combatStrafeDir === 'left' ? -1 : 1;
    const strafeDest = botPos.offset(rightVecX * strafeSign * 1.3, 0, rightVecZ * strafeSign * 1.3);
    if (!hasFloorBelow(strafeDest)) {
      combatStrafeDir = combatStrafeDir === 'left' ? 'right' : 'left';
    }

    const fwdDest = botPos.offset(-Math.sin(bot.entity.yaw) * 1.3, 0, -Math.cos(bot.entity.yaw) * 1.3);
    const safeFwd = !isNearHome(cfg.skyHome, 25) || hasFloorBelow(fwdDest);

    // W-tap sprint reset window after hitting
    const inWtap = now < combatWtapUntil;
    const tooClose = dist < 1.85;
    const shouldMoveForward = !tooClose && safeFwd && dist > 2.45 && !inWtap;
    const shouldSTap = tooClose && !isNearHome(cfg.skyHome, 25);
    const shouldStrafe = dist < 5.5 && !isEating;

    // Jump crits: hop when grounded, within range, cooldown nearly ready, and not blocking/eating
    const msUntilSwing = combatNextAttackAt - now;
    const targetBlocking = isTargetBlockingWithShield(target);
    const critChance = pvpMode === 'aggressive' ? 0.85 : 0.65;
    const canJumpCrit =
      !isEating &&
      !combatBlocking &&
      !targetBlocking &&
      bot.entity.onGround &&
      dist >= 2.0 &&
      dist <= 3.35 &&
      msUntilSwing > 140 &&
      msUntilSwing < 360 &&
      Math.random() < critChance;

    const shouldSprint =
      shouldMoveForward &&
      !inWtap &&
      !isEating &&
      !combatBlocking &&
      bot.food > 6;

    setMoveControls(
      shouldMoveForward,
      shouldSTap,
      shouldStrafe && combatStrafeDir === 'left',
      shouldStrafe && combatStrafeDir === 'right',
      canJumpCrit || (shouldMoveForward && bot.entity.isCollidedHorizontally && bot.entity.onGround),
      shouldSprint
    );

    // Brief shield raise while waiting on long cooldown (only if holding shield)
    const hasShield = bot.inventory.slots[45]?.name === 'shield';
    if (
      !isEating &&
      hasShield &&
      !combatBlocking &&
      dist < 3.8 &&
      msUntilSwing > 320 &&
      Math.random() < 0.35
    ) {
      try {
        bot.activateItem(true);
        combatBlocking = true;
        combatBlockStartedAt = now;
      } catch {}
    } else if (combatBlocking && (msUntilSwing <= 160 || dist > 4.6 || now - combatBlockStartedAt > 750)) {
      try { bot.deactivateItem(); } catch {}
      combatBlocking = false;
    }

    // Line-of-sight & reach & crosshair gate before attacking
    const canSee = hasLineOfSight(eyePos, aimPoint);
    if (!canSee) {
      if (!combatLostSightAt) combatLostSightAt = now;
      if (now - combatLostSightAt > 4500) {
        // Walk around corner briefly via pathfinder? Fall back to disengaging cleanly
        bot.pathfinder.setGoal(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2), true);
      }
      return;
    }
    combatLostSightAt = 0;

    const maxReach = pvpMode === 'aggressive' ? 2.98 : 2.9;
    const isFallingForCrit = !bot.entity.onGround && bot.entity.velocity.y < -0.05;
    const readyToSwing =
      !isEating &&
      !combatBlocking &&
      now >= combatNextAttackAt &&
      dist <= maxReach &&
      angleErrDeg <= (pvpMode === 'aggressive' ? 28 : 22);

    // If airborne from a crit jump, wait a tiny moment to swing on the way down (max +160 ms)
    const waitForFallingCrit =
      !bot.entity.onGround &&
      !isFallingForCrit &&
      bot.entity.velocity.y > -0.05 &&
      now - combatNextAttackAt < 160;

    if (readyToSwing && !waitForFallingCrit) {
      const heldName = bot.heldItem?.name || '';
      const baseCd = getWeaponCooldownMs(bot.heldItem);
      // Human-like cooldown variance (~93%–112% in legit mode, occasional small hesitation)
      const jitter =
        pvpMode === 'aggressive'
          ? rand(-20, 45)
          : Math.random() < 0.08
            ? rand(90, 220)
            : rand(-15, 95);

      bot.attack(target);
      combatLastAttackAt = now;
      combatNextAttackAt = now + Math.max(240, Math.floor(baseCd + jitter));

      // W-tap sprint reset after hit for stronger knockback
      combatWtapUntil = now + Math.floor(rand(80, 155));

      // Tag combat if hitting a player (or mob when COMBAT_TAG_MOBS=true)
      if (target.type === 'player' || cfg.combatTagMobs) {
        tagCombat(`hit ${target.username || target.name}`, null, true);
      }

      // If we swung an axe at a blocking shield, mark shield disabled for ~4.6s & switch back to sword
      if (heldName.endsWith('_axe') && targetBlocking) {
        combatTargetShieldBrokenUntil = now + 4600;
        combatWantAxeUntil = 0;
        combatLastWeaponCheck = 0; // switch back to sword on next tick
      }
    }
  } finally {
    combatTickBusy = false;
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
        try {
          await container.deposit(item.type, null, item.count);
          movedCount += item.count;
          await randDelay(150, 280);
        } catch {}
      }
      container.close();
      await randDelay(250, 420);
    } catch {
      if (container) container.close();
    }
  }

  await equipPlayerHead();
  return `Checked ${scanned} chest(s) and deposited ${movedCount} matching item(s).`;
}

// ---------------- Sleep Helper (with cooldown) ----------------
async function trySleep(isAuto = false) {
  if (!bot?.entity) return 'Bot is offline.';
  if (isInCombat()) return `Cannot sleep while in combat (${getCombatRemainingSec().toFixed(1)}s left).`;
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

// ---------------- Home & Sky-Base Helpers ----------------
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
  currentMovements.canDig = !enabled;
  currentMovements.allowParkour = !enabled;
  currentMovements.allow1by1towers = !enabled;
  currentMovements.maxDropDown = enabled ? 2 : 4;
}

function stopMovementForTeleport() {
  if (!bot) return;
  stopCombat();
  bot.pathfinder.setGoal(null);
  try { bot.collectBlock.cancelTask(); } catch {}
  bot.clearControlStates();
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
      bot.chat(`/sethome ${name}`);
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

  // Combat-tag lockout: never spam /home while tagged — queue and retreat instead
  if (isInCombat()) {
    pendingHome = name;
    if (isFighting) combatRetreating = true;
    const left = getCombatRemainingSec().toFixed(1);
    return (
      `In combat (${left}s left) — cannot run \`/home ${name}\` right now.\n` +
      `Queued \`/home ${name}\` to run automatically once the combat tag clears` +
      `${isFighting ? ' (switching to retreat mode to stay alive)' : ''}. Send \`!cancelhome\` to abort.`
    );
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
      bot.chat(`/home ${name}`);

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

    // Server said we are still in combat despite local timer — extend tag and re-queue
    if (!teleported && (joined.includes('in combat') || joined.includes('combat tag'))) {
      const secMatch = joined.match(/(\d+(?:\.\d+)?)\s*(?:s|sec|second)/);
      const waitSecs = secMatch ? Math.ceil(Number(secMatch[1])) + 1 : 6;
      tagCombat('server rejected /home', waitSecs);
      pendingHome = name;
      return `Server blocked \`/home ${name}\` due to combat. Re-queued for ~${waitSecs}s from now.${serverNote}`;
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

// ---------------- Combat-Tag Post-Expiry Runner ----------------
function startCombatMonitor() {
  if (combatMonitorInterval) clearInterval(combatMonitorInterval);
  combatMonitorInterval = setInterval(async () => {
    if (!bot?.entity || !authDone) return;
    const now = Date.now();

    // Clean old swing entries
    for (const [id, ts] of entitySwingMap.entries()) {
      if (now - ts > 3000) entitySwingMap.delete(id);
    }

    // Wait until combat tag expires + short safety buffer
    if (isInCombat() || now < combatSafeAfter) return;

    // 1. Fire queued /home command automatically once tag is cleared
    if (pendingHome) {
      const targetHome = pendingHome;
      pendingHome = null;
      stopCombat();
      notify(`Combat tag cleared — running queued \`/home ${targetHome}\`...`);
      const res = await goToHome(targetHome);
      notify(res);
      return;
    }

    // 2. Run deferred scheduled logout safely once out of combat
    if (pendingScheduledLogout && !isFighting && !forceStayOnline && !manualHoldOffline) {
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
  pendingHome = null;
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
  isFighting = false;
  isTryingToSleep = false;
  lastSleepAttempt = 0;

  console.log(`[MC] Connecting to ${cfg.host}:${cfg.port} as ${cfg.username} (v${cfg.version})...`);

  const instance = mineflayer.createBot({
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    version: cfg.version,
    auth: cfg.auth,
  });

  bot = instance;
  instance.loadPlugin(pathfinder);
  instance.loadPlugin(tool);
  instance.loadPlugin(collectBlock);

  instance._client.on('show_dialog', (packet) => {
    handleShowDialog(instance, packet);
  });

  // Pro Combat loop runs on 20 TPS physicsTick
  instance.on('physicsTick', () => {
    if (bot === instance && isFighting) {
      runCombatTick();
    }
  });

  // Track recent entity swings for accurate auto-defend attribution
  instance.on('entitySwingArm', (entity) => {
    if (bot === instance && entity?.id) {
      entitySwingMap.set(entity.id, Date.now());
    }
  });

  // Detect hits on bot: trigger combat tag + human-delayed auto-defend
  instance.on('entityHurt', async (entity) => {
    if (bot !== instance || !instance.entity || entity.id !== instance.entity.id) return;
    if (!authDone) return;

    const now = Date.now();
    const myPos = instance.entity.position;

    // Look for nearest player or mob within 6.2 blocks who swung recently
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
      return; // Never auto-attack owner
    }

    combatLastDefendTrigger = now;
    await randDelay(220, 450); // Human reaction delay before fighting back
    if (bot === instance && !isFighting && attacker.isValid) {
      const retreat = Boolean(pendingHome) || (attacker.type === 'player' && instance.health <= cfg.pvpRetreatHp);
      startCombat(attacker, retreat);
      notify(
        `Under attack by \`${attacker.username || attacker.name}\` — ${retreat ? 'retreating' : 'defending'} (${pvpMode} mode).`
      );
    }
  });

  // CombatLogX / ActionBar / BossBar detection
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
    if (bot !== instance) return;

    const movements = new Movements(instance);
    movements.canDig = true;
    movements.allow1by1towers = true;
    instance.pathfinder.setMovements(movements);
    currentMovements = movements;

    if (isNearHome(cfg.skyHome, 25)) {
      setSkyBaseSafety(true);
    }

    if (spawnAuthTimer) clearTimeout(spawnAuthTimer);
    spawnAuthTimer = setTimeout(() => {
      if (bot === instance && !authDone && authAttemptsSent === 0) {
        sendAuthCommand(instance);
      }
    }, 3500);

    await randDelay(1000, 2200);
    if (bot !== instance) return;

    const hasHead = await equipPlayerHead();
    await equipBestArmor();
    startIdleBehavior();
    startCombatMonitor();
    eatInterval = setInterval(checkAutoEat, 2500);
    scheduleNextSession();

    const pos = instance.entity.position.floored();
    const safety = isNearHome(cfg.skyHome, 25) ? 'ON (sky base)' : 'OFF';
    notify(
      `Online at (${pos.x}, ${pos.y}, ${pos.z}) | HP: ${instance.health} | Food: ${instance.food} | ` +
        `Reg: ${isUserRegistered() ? 'yes' : 'no'} | PvP: ${pvpMode} | ` +
        `Player head: ${hasHead ? 'EQUIPPED' : 'MISSING — drop me a player_head'} | Sky safety: ${safety}`
    );
  });

  // Auto-equip player_head on pickup
  instance.on('playerCollect', async (collector) => {
    if (bot === instance && collector?.username === instance.username) {
      await sleep(400);
      await equipPlayerHead();
      await equipBestArmor();
    }
  });

  // Cooldown-guarded auto-sleep (skips if in combat)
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

  // Server message logging + auth handling + combat-tag checks + whitelisted auto-/tpaccept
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

    // 1. Mark auth complete (includes AuthMe wording)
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
      await equipPlayerHead();
      await equipBestArmor();
      notify('Authenticated and ready to play.');
      return;
    }

    // 2. Stop retrying on wrong password / strict rejection
    if (
      !authDone &&
      (lower.includes('wrong password') ||
        lower.includes('incorrect password') ||
        lower.includes('invalid password') ||
        lower.includes('passwords do not match') ||
        lower.includes('password is too short') ||
        lower.includes('too many login attempts'))
    ) {
      authFailedPause = true;
      manualHoldOffline = true;
      notify(`Auth stopped: \`${clean}\`. Fix \`BOT_PASSWORD\`, restart, or send \`!join\`.`);
      return;
    }

    // 3. Auto-switch once on explicit server response (includes "isn't registered")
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

    // 4. First-time chat prompt trigger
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

    // 5. Whitelisted auto /tpaccept only for OWNER_MC_USERNAME (after login & not in combat)
    if (
      authDone &&
      !isInCombat() &&
      cfg.ownerMc &&
      lower.includes(cfg.ownerMc.toLowerCase()) &&
      (lower.includes('has requested to teleport') ||
        lower.includes('wants to teleport') ||
        lower.includes('sent you a teleport request'))
    ) {
      await randDelay(1500, 3200);
      if (bot === instance && !isInCombat()) {
        instance.chat('/tpaccept');
        notify(`Accepted TPA request from ${cfg.ownerMc}.`);
      }
    }
  });

  instance.on('kicked', (reason) => {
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
    console.log('[MC] Error:', err.message);
  });

  instance.on('end', (reason) => {
    console.log('[MC] Disconnected:', reason);
    if (bot !== instance) return;
    bot = null;
    currentMovements = null;
    busy = false;
    isEating = false;
    isEquippingArmor = false;
    isFighting = false;
    combatTarget = null;
    combatBlocking = false;
    isTryingToSleep = false;
    combatUntil = 0;
    pendingHome = null;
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

  // Offline-capable commands
  if (cmd === 'join') {
    if (bot) return reply('Already online.');
    startBot();
    return reply('Connecting to server...');
  }

  if (cmd === 'leave') {
    const force = parts[0] === 'force';
    if (!force && bot && isInCombat()) {
      pendingScheduledLogout = true;
      return reply(
        `In combat (${getCombatRemainingSec().toFixed(1)}s left) — logging out now may kill the bot and drop gear! ` +
          'Scheduled logout queued for once combat ends. Send `!leave force` to disconnect immediately.'
      );
    }
    disconnectBot(true);
    return reply('Disconnected and paused auto-rejoin. Send `!join` to reconnect.');
  }

  if (cmd === 'stay') {
    forceStayOnline = !forceStayOnline;
    if (forceStayOnline) {
      pendingScheduledLogout = false;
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
    const combatStr = isInCombat() ? `TAGGED (${getCombatRemainingSec().toFixed(1)}s)` : 'clear';
    const qStr = pendingHome ? ` | Queued home: \`${pendingHome}\`` : '';
    return reply(
      `Pos: (${p.x}, ${p.y}, ${p.z}) | HP: ${bot.health} | Food: ${bot.food} | Helmet: \`${head}\` | Offhand: \`${off}\` | ` +
        `Auth: ${authDone ? 'done' : 'pending'} | Reg: ${isUserRegistered() ? 'yes' : 'no'} | ` +
        `Combat: ${combatStr} | PvP: ${pvpMode}${qStr}`
    );
  }

  if (cmd === 'resetauth') {
    markRegistered(false);
    return reply(`Cleared registered status for \`${cfg.username}\`. Next join will run \`/register\` once.`);
  }

  if (cmd === 'cancelhome') {
    if (!pendingHome) return reply('No home teleport is queued.');
    const old = pendingHome;
    pendingHome = null;
    combatRetreating = false;
    return reply(`Cancelled queued \`/home ${old}\`.`);
  }

  if (cmd === 'pvpmode') {
    const next = (parts[0] || '').toLowerCase();
    if (next !== 'legit' && next !== 'aggressive') {
      return reply(`Current mode: **${pvpMode}**. Usage: \`!pvpmode legit\` or \`!pvpmode aggressive\`.`);
    }
    pvpMode = next;
    return reply(`PvP mode set to **${pvpMode}**.`);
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
        '`!kill Steve` or `!kill zombie` • `!retreat` • `!pvpmode legit` / `!pvpmode aggressive` • `!autodefend on` / `!autodefend off`',
        '`!mine iron_ore 8` (add `--force` near sky base) • `!sleep` • `!autosleep on` / `!autosleep off` • `!sort` • `!wearhead`',
        '`!sethome base` • `!sethome ground` • `!home base` • `!home ground` • `!base` • `!ground` • `!cancelhome` • `!homes` • `!forgethome ground` • `!dig on` / `!dig off`',
        '`!tpa` or `!tpa Steve` • `!tpaccept` • `!raw /list`',
      ].join('\n')
    );
  }

  if (!bot || !bot.entity) return reply('Bot is offline. Send `!join` first.');

  // Manual auth overrides
  if (cmd === 'register') {
    if (!cfg.password) return reply('Set `BOT_PASSWORD` in `.env` first.');
    authFailedPause = false;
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
    lastAuthSent = Date.now();
    bot.chat(`/login ${cfg.password}`);
    return reply('Sent `/login` using `BOT_PASSWORD` from `.env`.');
  }

  // Action commands
  if (cmd === 'stop') {
    busy = false;
    pendingHome = null;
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
    return reply(`Switching to retreat mode (combat tag: ${isInCombat() ? getCombatRemainingSec().toFixed(1) + 's left' : 'clear'}).`);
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
        ((e.name || '').toLowerCase() === targetName ||
          (e.username || '').toLowerCase() === targetName)
    );
    if (!entity) return reply(`No \`${targetName}\` found nearby.`);

    stopMovementForTeleport();
    startCombat(entity, false);
    return reply(`Engaging \`${entity.username || entity.name}\` in **${pvpMode}** mode.`);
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
    const ok = await equipPlayerHead();
    return reply(ok ? 'Player head equipped.' : 'No `player_head` found in inventory.');
  }
  
  if (cmd === 'weararmor') {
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

  // Home & sky-base commands (all respect combat-tag lockout)
  if (cmd === 'sethome') return reply(await setHomeOnServer(parts[0]));
  if (cmd === 'home') return reply(await goToHome(parts[0]));
  if (cmd === 'base') return reply(await goToHome(cfg.skyHome));
  if (cmd === 'ground') return reply(await goToHome(cfg.groundHome));

  if (cmd === 'dig') {
    const enable = parts[0] !== 'off';
    setSkyBaseSafety(!enable);
    return reply(`Digging, parkour, and pillaring: **${enable ? 'ON' : 'OFF (sky-base safe)'}**.`);
  }

  // Teleport & raw command
  if (cmd === 'tpa') {
    if (isInCombat() && !parts.includes('--force')) {
      return reply(`In combat (${getCombatRemainingSec().toFixed(1)}s left) — \`/tpa\` is usually blocked. Wait or add \`--force\`.`);
    }
    const cleanParts = parts.filter((p) => p !== '--force');
    const target = cleanParts[0] || cfg.ownerMc;
    if (!target) return reply('Usage: `!tpa Steve`');
    bot.chat(`/tpa ${target}`);
    return reply(`Sent \`/tpa ${target}\`.`);
  }

  if (cmd === 'tpaccept') {
    if (isInCombat() && !parts.includes('--force')) {
      return reply(`In combat (${getCombatRemainingSec().toFixed(1)}s left) — \`/tpaccept\` is usually blocked.`);
    }
    bot.chat('/tpaccept');
    return reply('Sent `/tpaccept`.');
  }

  if (cmd === 'raw') {
    const rawText = message.content.trim().replace(/^!raw\s*/i, '');
    if (!rawText) return reply('Usage: `!raw /list`');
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
