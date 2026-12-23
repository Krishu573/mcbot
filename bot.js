require('dotenv').config();
const http = require('http');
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
const { plugin: pvp } = require('mineflayer-pvp');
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
  registerConfirm: process.env.REGISTER_CONFIRM !== 'false', // true = /register <pw> <pw>, false = /register <pw>
  dialogSendCancel: process.env.DIALOG_SEND_CANCEL === 'true', // keep false to avoid 1.21.11 DecoderException
  ownerMc: (process.env.OWNER_MC_USERNAME || '').trim(),
  skyHome: (process.env.SKY_HOME_NAME || 'base').trim().toLowerCase(),
  groundHome: (process.env.GROUND_HOME_NAME || 'ground').trim().toLowerCase(),
  discordToken: (process.env.DISCORD_TOKEN || '').trim(),
  discordOwnerId: (process.env.DISCORD_OWNER_ID || '').trim(),
  schedulerEnabled: process.env.SCHEDULER_ENABLED !== 'false',
  onlineMin: Number(process.env.ONLINE_MIN_MINS || 25),
  onlineMax: Number(process.env.ONLINE_MAX_MINS || 65),
  offlineMin: Number(process.env.OFFLINE_MIN_MINS || 20),
  offlineMax: Number(process.env.OFFLINE_MAX_MINS || 55),
  activeStart: Number(process.env.ACTIVE_HOUR_START ?? 0),
  activeEnd: Number(process.env.ACTIVE_HOUR_END ?? 24),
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
let spawnAuthTimer = null;

let manualHoldOffline = false;
let forceStayOnline = false;
let autoSleep = true;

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
let pendingAuthMode = null; // 'register' | 'login' | null
let lastAuthSent = 0;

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
  if (spawnAuthTimer) clearTimeout(spawnAuthTimer);
  sessionTimer = reconnectTimer = idleTimer = eatInterval = spawnAuthTimer = null;
}

function scheduleNextSession() {
  if (sessionTimer) clearTimeout(sessionTimer);
  sessionTimer = null;
  if (!cfg.schedulerEnabled || forceStayOnline || manualHoldOffline) return;

  const onlineMs = Math.floor(rand(cfg.onlineMin, cfg.onlineMax) * 60_000);
  console.log(`[SCHED] Will disconnect in ${(onlineMs / 60000).toFixed(1)} min.`);
  sessionTimer = setTimeout(() => {
    if (forceStayOnline || manualHoldOffline) return;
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
  clearTimers();
  busy = false;
  isEating = false;
  isFighting = false;
  isTryingToSleep = false;
  currentMovements = null;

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

  // Prevent spamming the same command repeatedly on reminder messages
  if (!isModeSwitch && authAttemptsSent >= 1) return;

  const now = Date.now();
  if (now - lastAuthSent < 4000) return;

  let mode;
  if (forcedMode) {
    if (!isModeSwitch && forcedMode === 'register' && isUserRegistered()) {
      mode = 'login';
    } else {
      mode = forcedMode;
    }
  } else {
    mode = isUserRegistered() ? 'login' : (pendingAuthMode || 'register');
  }

  authAttemptsSent += 1;
  lastAuthSent = now;

  if (mode === 'register') {
    const cmd = cfg.registerConfirm
      ? `/register ${cfg.password} ${cfg.password}`
      : `/register ${cfg.password}`;
    instance.chat(cmd);
    notify('Sent `/register` (one-time) and saved to `state.json`. Future joins will use `/login`.');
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
        console.log(`[DIALOG] Ran dialog cancel command: ${cmd}`);
      } else if (act.type === 'minecraft:dynamic/run_command' && act.template && instance.entity) {
        const cmd = act.template.startsWith('/') ? act.template : `/${act.template}`;
        instance.chat(cmd);
        console.log(`[DIALOG] Ran dialog dynamic command: ${cmd}`);
      }
    } catch (err) {
      console.log('[DIALOG] Cancel action failed (continuing to chat auth):', err.message);
    }
  } else {
    console.log('[DIALOG] Cancel closes locally (equivalent to Esc).');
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
  const equipped = bot.inventory.slots[5]; // Helmet slot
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

// ---------------- Auto-Eat ----------------
const BANNED_FOODS = new Set([
  'rotten_flesh',
  'spider_eye',
  'poisonous_potato',
  'pufferfish',
  'chorus_fruit',
]);

async function checkAutoEat() {
  if (!bot || !authDone || isEating || !bot.entity || bot.isSleeping) return;
  if (bot.food >= 16 && bot.health >= 14) return;

  const foods = bot.registry.foodsByName;
  const candidates = bot.inventory
    .items()
    .filter((i) => foods[i.name] && !BANNED_FOODS.has(i.name))
    .sort((a, b) => (foods[b.name]?.foodPoints || 0) - (foods[a.name]?.foodPoints || 0));

  if (candidates.length === 0) return;

  const prevSlot = bot.quickBarSlot;
  isEating = true;
  try {
    await bot.equip(candidates[0], 'hand');
    await bot.consume();
    console.log(`[EAT] Ate ${candidates[0].name} (food=${bot.food}, hp=${bot.health})`);
  } catch (err) {
    console.log('[EAT] Consume interrupted:', err.message);
  } finally {
    isEating = false;
    try {
      bot.setQuickBarSlot(prevSlot);
    } catch {}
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
  isFighting = false;
  bot.pathfinder.setGoal(null);
  bot.pvp.stop();
  try {
    bot.collectBlock.cancelTask();
  } catch {}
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
  if (!name) {
    return 'Usage: `!sethome base` (single word, no spaces or brackets).';
  }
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

    const serverNote = replies.length ? `\nServer: \`${replies.join(' | ')}\`` : '';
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

// ---------------- Mining Block Resolver (auto-includes deepslate ores) ----------------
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
    if (!bot || !authDone || busy || isEating || isTryingToSleep || bot.isSleeping || !bot.entity) return;
    if (Math.random() < 0.45) {
      const yaw = bot.entity.yaw + rand(-1.2, 1.2);
      const pitch = Math.max(-0.5, Math.min(0.5, rand(-0.3, 0.3)));
      bot.look(yaw, pitch, false).catch(() => {});
    }
  }, 9000);
}

// ---------------- Start Mineflayer Bot ----------------
function startBot() {
  if (bot) return;

  manualHoldOffline = false;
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
  instance.loadPlugin(pvp);

  // Hook raw show_dialog packet (fires in configuration and play states)
  instance._client.on('show_dialog', (packet) => {
    handleShowDialog(instance, packet);
  });

  instance.on('stoppedAttacking', () => {
    if (bot === instance && isFighting) {
      isFighting = false;
      busy = false;
    }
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

    // Fallback auth timer if no dialog or chat prompt triggers first
    if (spawnAuthTimer) clearTimeout(spawnAuthTimer);
    spawnAuthTimer = setTimeout(() => {
      if (bot === instance && !authDone && authAttemptsSent === 0) {
        sendAuthCommand(instance);
      }
    }, 3500);

    await randDelay(1000, 2200);
    if (bot !== instance) return;

    const hasHead = await equipPlayerHead();
    startIdleBehavior();
    eatInterval = setInterval(checkAutoEat, 2500);
    scheduleNextSession();

    const pos = instance.entity.position.floored();
    const safety = isNearHome(cfg.skyHome, 25) ? 'ON (sky base)' : 'OFF';
    notify(
      `Online at (${pos.x}, ${pos.y}, ${pos.z}) | HP: ${instance.health} | Food: ${instance.food} | ` +
        `Reg: ${isUserRegistered() ? 'yes' : 'no'} | ` +
        `Player head: ${hasHead ? 'EQUIPPED' : 'MISSING — drop me a player_head'} | Sky safety: ${safety}`
    );
  });

  // Equip player_head automatically whenever picked up
  instance.on('playerCollect', async (collector) => {
    if (bot === instance && collector?.username === instance.username) {
      await sleep(400);
      await equipPlayerHead();
    }
  });

  // Cooldown-guarded auto-sleep check (only after login completes)
  instance.on('time', () => {
    if (
      bot === instance &&
      autoSleep &&
      authDone &&
      !busy &&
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

  // Server message logging + auth handling + whitelisted auto-/tpaccept
  instance.on('messagestr', async (msg, position) => {
    if (bot !== instance) return;
    const clean = (msg || '').trim();
    if (clean) {
      console.log(`[CHAT:${position}] ${clean}`);
    }
    if (isLikelyPlayerChat(clean, position)) return;

    const lower = clean.toLowerCase();

    // Forward early auth-related system messages to Discord so errors are visible immediately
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

    // 1. Mark auth complete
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
      notify(`Auth stopped: \`${clean}\`. Fix \`BOT_PASSWORD\` in \`.env\`, restart, or send \`!join\`.`);
      return;
    }

    // 3. Auto-switch once if server says already registered or not registered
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

    // 4. First-time chat prompt trigger (runs only if nothing has been sent yet)
    if (!authDone && authAttemptsSent === 0 && !authFailedPause) {
      if (lower.includes('/login') || lower.includes('please login')) {
        if (spawnAuthTimer) {
          clearTimeout(spawnAuthTimer);
          spawnAuthTimer = null;
        }
        await randDelay(1500, 2500);
        if (bot === instance && !authDone) {
          sendAuthCommand(instance, 'login');
        }
      } else if (
        !isUserRegistered() &&
        (lower.includes('/register') || lower.includes('please register'))
      ) {
        if (spawnAuthTimer) {
          clearTimeout(spawnAuthTimer);
          spawnAuthTimer = null;
        }
        await randDelay(1500, 2500);
        if (bot === instance && !authDone) {
          sendAuthCommand(instance, 'register');
        }
      }
    }

    // 5. Whitelisted auto /tpaccept only for OWNER_MC_USERNAME (after login)
    if (
      authDone &&
      cfg.ownerMc &&
      lower.includes(cfg.ownerMc.toLowerCase()) &&
      (lower.includes('has requested to teleport') ||
        lower.includes('wants to teleport') ||
        lower.includes('sent you a teleport request'))
    ) {
      await randDelay(1500, 3200);
      if (bot === instance) {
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
    isFighting = false;
    isTryingToSleep = false;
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

  // Commands that work offline
  if (cmd === 'join') {
    if (bot) return reply('Already online.');
    startBot();
    return reply('Connecting to server...');
  }

  if (cmd === 'leave') {
    disconnectBot(true);
    return reply('Disconnected and paused auto-rejoin. Send `!join` to reconnect.');
  }

  if (cmd === 'stay') {
    forceStayOnline = !forceStayOnline;
    if (forceStayOnline && sessionTimer) {
      clearTimeout(sessionTimer);
      sessionTimer = null;
    } else if (!forceStayOnline && bot) {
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
    return reply(
      `Pos: (${p.x}, ${p.y}, ${p.z}) | HP: ${bot.health} | Food: ${bot.food} | Helmet: \`${head}\` | ` +
        `Auth: ${authDone ? 'done' : 'pending'} | Reg: ${isUserRegistered() ? 'yes' : 'no'} | Busy: ${busy}`
    );
  }

  if (cmd === 'resetauth') {
    markRegistered(false);
    return reply(`Cleared registered status for \`${cfg.username}\`. Next join will run \`/register\` once.`);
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
        '`!status` • `!join` • `!leave` • `!stay` • `!inv`',
        '`!register` • `!login` • `!resetauth`',
        '`!follow` or `!follow Steve` • `!goto 100 64 -50` • `!stop`',
        '`!mine iron_ore 8` (add `--force` near sky base) • `!kill zombie`',
        '`!sleep` • `!autosleep on` / `!autosleep off` • `!sort` • `!wearhead`',
        '`!sethome base` • `!sethome ground` • `!home base` • `!home ground`',
        '`!base` • `!ground` • `!homes` • `!forgethome ground` • `!dig on` / `!dig off`',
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
    markRegistered(true);
    return reply('Sent `/register` once and saved to `state.json`. Future joins will use `/login`.');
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
    stopMovementForTeleport();
    return reply('Stopped all active tasks.');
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
    if (!targetName) return reply('Usage: `!kill zombie`');
    const entity = bot.nearestEntity(
      (e) =>
        (e.name || '').toLowerCase() === targetName ||
        (e.username || '').toLowerCase() === targetName
    );
    if (!entity) return reply(`No \`${targetName}\` found nearby.`);

    stopMovementForTeleport();
    isFighting = true;
    busy = true;
    reply(`Attacking \`${entity.username || entity.name}\`...`);
    try {
      bot.pvp.attack(entity);
    } catch (e) {
      isFighting = false;
      busy = false;
      reply(`Combat failed: ${e.message}`);
    }
    return;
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

  // Home & sky-base commands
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
    const target = parts[0] || cfg.ownerMc;
    if (!target) return reply('Usage: `!tpa Steve`');
    bot.chat(`/tpa ${target}`);
    return reply(`Sent \`/tpa ${target}\`.`);
  }

  if (cmd === 'tpaccept') {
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

discord.login(cfg.discordToken);
