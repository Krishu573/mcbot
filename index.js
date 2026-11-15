const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { plugin: pvp } = require('mineflayer-pvp');
const http = require('http');

// ==========================================
// 1. CONFIGURATION
// ==========================================
const CONFIG = {
  host: 'YOUR_SERVER_NAME.aternos.me', // Your Aternos DynIP or address
  port: 12345,                        // Your Aternos server port
  username: 'AFK_GuardBot',           // Bot's in-game name
  version: false,                     // Auto-detect version (or specify e.g. '1.20.4')
  master: 'YourMinecraftUsername'     // Your exact Minecraft username
};

// Hostile mobs to target when Guard Mode is enabled
const HOSTILE_MOBS = new Set([
  'zombie', 'skeleton', 'spider', 'creeper', 'drowned',
  'husk', 'stray', 'witch', 'enderman', 'pillager', 'phantom', 'slime'
]);

// Weapon priority from strongest to weakest
const WEAPON_ORDER = [
  'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'
];

// Items kept during standard !deposit or pre-sleep storage
const ESSENTIAL_ITEMS = new Set([
  ...WEAPON_ORDER,
  'shield', 'bow', 'crossbow', 'arrow',
  'cooked_beef', 'cooked_porkchop', 'golden_carrot', 'bread', 'golden_apple',
  'totem_of_undying', 'water_bucket'
]);

// ==========================================
// 2. REPLIT KEEP-ALIVE SERVER
// ==========================================
const PORT = process.env.PORT || 3000;

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Minecraft Bot is active and running!\n');
}).listen(PORT, () => {
  console.log(`[*] Keep-alive HTTP server listening on port ${PORT}`);
});

// ==========================================
// 3. MAIN BOT INITIALIZATION
// ==========================================
function startBot() {
  console.log(`[*] Connecting ${CONFIG.username} to ${CONFIG.host}:${CONFIG.port}...`);

  const bot = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.username,
    version: CONFIG.version
  });

  // Load plugins
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(pvp);

  // State trackers
  let guardMode = false;
  let isBusy = false; // Prevents overlapping sleep/chest tasks
  let antiAfkTimer = null;
  let guardTimer = null;
  let nightTimer = null;

  // ------------------------------------------
  // Helper: Equip Strongest Weapon
  // ------------------------------------------
  async function equipBestWeapon() {
    for (const name of WEAPON_ORDER) {
      const item = bot.inventory.items().find(i => i.name === name);
      if (item) {
        try {
          await bot.equip(item, 'hand');
          return;
        } catch (err) {
          console.error(`[!] Equip error (${name}):`, err.message);
        }
      }
    }
  }

  // ------------------------------------------
  // Helper: Deposit Items into Nearby Chest
  // ------------------------------------------
  async function depositItems(depositAll = false, silent = false) {
    if (isBusy) return;

    const targetChest = bot.findBlock({
      matching: block => ['chest', 'trapped_chest', 'barrel'].includes(block.name),
      maxDistance: 15
    });

    if (!targetChest) {
      if (!silent) bot.chat('No chest or barrel found within 15 blocks.');
      return;
    }

    const itemsToDeposit = bot.inventory.items().filter(item => {
      if (depositAll) return true;
      return !ESSENTIAL_ITEMS.has(item.name);
    });

    if (itemsToDeposit.length === 0) {
      if (!silent) bot.chat('No non-essential items to store.');
      return;
    }

    isBusy = true;
    if (!silent) bot.chat(`Walking to ${targetChest.name} to store ${itemsToDeposit.length} stack(s)...`);

    try {
      await bot.pathfinder.goto(
        new goals.GoalNear(targetChest.position.x, targetChest.position.y, targetChest.position.z, 2)
      );

      const chest = await bot.openContainer(targetChest);

      for (const item of itemsToDeposit) {
        try {
          await chest.deposit(item.type, null, item.count);
        } catch (err) {
          if (!silent) bot.chat('Chest is full! Stopping transfer.');
          break;
        }
      }

      chest.close();
      if (!silent) bot.chat('Finished storing items.');
    } catch (err) {
      console.error('[!] Chest interaction error:', err.message);
      if (!silent) bot.chat(`Storage failed: ${err.message}`);
    } finally {
      isBusy = false;
    }
  }

  // ------------------------------------------
  // Helper: Nighttime Deposit & Sleep Routine
  // ------------------------------------------
  async function attemptSleep(manualTrigger = false) {
    if (isBusy || bot.isSleeping || bot.pvp.target) return;

    const time = bot.time.timeOfDay;
    const isNight = time >= 12542 && time <= 23458;
    const isStorming = bot.isRaining && time >= 12010;

    if (!isNight && !isStorming) {
      if (manualTrigger) bot.chat('It is not night or thunderstorming yet.');
      return;
    }

    const bedBlock = bot.findBlock({
      matching: block => block.name.endsWith('_bed'),
      maxDistance: 20
    });

    if (!bedBlock) {
      if (manualTrigger) bot.chat('No bed found within 20 blocks.');
      return;
    }

    // Store excess loot before sleeping if a chest is nearby
    await depositItems(false, true);

    isBusy = true;
    console.log(`[*] Navigating to bed at ${bedBlock.position}...`);

    try {
      await bot.pathfinder.goto(
        new goals.GoalGetToBlock(bedBlock.position.x, bedBlock.position.y, bedBlock.position.z)
      );
      await bot.sleep(bedBlock);
      console.log('[+] Bot is now sleeping.');
    } catch (err) {
      console.log(`[!] Sleep failed: ${err.message}`);
      if (manualTrigger) bot.chat(`Cannot sleep: ${err.message}`);
    } finally {
      isBusy = false;
    }
  }

  // ------------------------------------------
  // Lifecycle & Spawn Events
  // ------------------------------------------
  bot.on('login', () => {
    console.log(`[+] ${bot.username} logged into the server.`);
  });

  bot.on('spawn', () => {
    console.log('[+] Bot spawned. Configuring movement profiles...');
    const defaultMovements = new Movements(bot);
    bot.pathfinder.setMovements(defaultMovements);

    // Clear old intervals if respawned
    clearInterval(antiAfkTimer);
    clearInterval(guardTimer);
    clearInterval(nightTimer);

    // 1. Anti-AFK Jump (every 45 seconds when idle)
    antiAfkTimer = setInterval(() => {
      if (!bot.entity || bot.isSleeping || bot.pvp.target || isBusy || bot.pathfinder.isMoving()) return;
      bot.setControlState('jump', true);
      setTimeout(() => bot.setControlState('jump', false), 400);
    }, 45000);

    // 2. Guard Scanner (every 1 second when guardMode is true)
    guardTimer = setInterval(async () => {
      if (!guardMode || bot.pvp.target || bot.isSleeping || isBusy) return;

      const hostile = bot.nearestEntity(e => {
        if (!e || e.type !== 'mob') return false;
        return HOSTILE_MOBS.has(e.name?.toLowerCase());
      });

      if (hostile && bot.entity.position.distanceTo(hostile.position) <= 10) {
        console.log(`[!] Guard engaging ${hostile.name}`);
        await equipBestWeapon();
        bot.pvp.attack(hostile);
      }
    }, 1000);

    // 3. Auto-Sleep Check (every 10 seconds)
    nightTimer = setInterval(() => {
      attemptSleep(false);
    }, 10000);
  });

  // ------------------------------------------
  // Death & Auto-Respawn
  // ------------------------------------------
  bot.on('death', () => {
    console.log('[-] Bot died. Resetting tasks and respawning...');
    bot.pathfinder.setGoal(null);
    bot.pvp.stop();
    isBusy = false;

    setTimeout(() => {
      bot.respawn();
      console.log('[+] Respawn packet sent.');
    }, 2000);
  });

  bot.on('wake', () => {
    console.log('[+] Bot woke up.');
    isBusy = false;
  });

  // ------------------------------------------
  // Reactive Combat Defense
  // ------------------------------------------
  bot.on('entityHurt', async (entity) => {
    if (entity !== bot.entity) return;

    if (bot.isSleeping) {
      try { await bot.wake(); } catch (e) {}
    }

    if (bot.pvp.target) return;

    const attacker = bot.nearestEntity(e => {
      if (!e || e === bot.entity) return false;
      if (e.type === 'player' && e.username === CONFIG.master) return false;
      return e.type === 'mob' || e.type === 'player';
    });

    if (attacker && bot.entity.position.distanceTo(attacker.position) < 6) {
      console.log(`[!] Retaliating against ${attacker.name || attacker.username}`);
      isBusy = false;
      await equipBestWeapon();
      bot.pvp.attack(attacker);
    }
  });

  // ------------------------------------------
  // Chat Commands
  // ------------------------------------------
  bot.on('chat', async (username, message) => {
    if (username === bot.username) return;
    console.log(`[Chat] ${username}: ${message}`);

    if (username !== CONFIG.master) return;

    const args = message.trim().split(/\s+/);
    const command = args[0].toLowerCase();

    switch (command) {
      case '!status': {
        const pos = bot.entity.position.floored();
        const hp = Math.round(bot.health);
        const food = Math.round(bot.food);
        bot.chat(`HP: ${hp}/20 | Food: ${food}/20 | Guard: ${guardMode ? 'ON' : 'OFF'} | Pos: ${pos.x}, ${pos.y}, ${pos.z}`);
        break;
      }

      case '!follow': {
        const target = bot.players[username]?.entity;
        if (!target) {
          bot.chat('Cannot see you. Come closer into render distance.');
          return;
        }
        bot.pvp.stop();
        isBusy = false;
        bot.chat(`Following ${username}...`);
        bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
        break;
      }

      case '!guard': {
        guardMode = !guardMode;
        if (!guardMode) bot.pvp.stop();
        bot.chat(`Guard mode is now ${guardMode ? 'ENABLED' : 'DISABLED'}.`);
        break;
      }

      case '!stop': {
        guardMode = false;
        isBusy = false;
        bot.pvp.stop();
        bot.pathfinder.setGoal(null);
        bot.clearControlStates();
        bot.chat('Stopped all movement, combat, and tasks.');
        break;
      }

      case '!sleep': {
        await attemptSleep(true);
        break;
      }

      case '!wake': {
        if (bot.isSleeping) {
          await bot.wake();
          bot.chat('Woke up.');
        } else {
          bot.chat('I am not sleeping.');
        }
        break;
      }

      case '!deposit':
      case '!store': {
        await depositItems(false, false);
        break;
      }

      case '!depositall': {
        await depositItems(true, false);
        break;
      }

      case '!drop': {
        const items = bot.inventory.items();
        if (items.length === 0) {
          bot.chat('Inventory is empty.');
          return;
        }
        bot.chat(`Dropping ${items.length} stack(s)...`);
        for (const item of items) {
          try {
            await bot.tossStack(item);
          } catch (err) {
            console.error(`Failed to toss ${item.name}:`, err.message);
          }
        }
        bot.chat('Finished dropping items.');
        break;
      }

      case '!help': {
        bot.chat('Commands: !status, !follow, !guard, !stop, !sleep, !wake, !deposit, !depositall, !drop');
        break;
      }
    }
  });

  // ------------------------------------------
  // Disconnect & Auto-Reconnect Handling
  // ------------------------------------------
  bot.on('kicked', (reason) => {
    console.log(`[-] Kicked from server: ${reason}`);
  });

  bot.on('error', (err) => {
    console.error(`[!] Bot Error: ${err.message}`);
  });

  bot.on('end', () => {
    console.log('[-] Disconnected. Clearing timers and reconnecting in 20 seconds...');
    clearInterval(antiAfkTimer);
    clearInterval(guardTimer);
    clearInterval(nightTimer);
    setTimeout(startBot, 20000);
  });
}

startBot();
