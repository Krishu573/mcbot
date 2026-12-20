const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mineflayer = require('mineflayer');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// Keep-alive / health-check endpoint for UptimeRobot / cron-job.org
app.get('/ping', (req, res) => res.send('OK'));

// Configure your Minecraft server details via environment variables (or defaults below)
const bot = mineflayer.createBot({
  host: process.env.MC_HOST || 'YOUR_SERVER_IP',
  port: parseInt(process.env.MC_PORT || '25565', 10),
  username: process.env.MC_USERNAME || 'WebBot',
  version: process.env.MC_VERSION || '1.21.11',
  auth: 'offline',
});

const ENABLE_VIEWER = process.env.ENABLE_VIEWER === 'true';

bot.once('spawn', () => {
  console.log('Bot spawned!');

  // Optional 3D viewer and inventory viewer (for local PC testing only)
  // To enable locally: npm install prismarine-viewer mineflayer-web-inventory
  // Then set ENABLE_VIEWER=true
  if (ENABLE_VIEWER) {
    try {
      const { mineflayer: mineflayerViewer } = require('prismarine-viewer');
      const inventoryViewer = require('mineflayer-web-inventory');
      mineflayerViewer(bot, { port: 3007, firstPerson: true, viewDistance: 4 });
      inventoryViewer(bot, { port: 3008 });
      console.log('3D Viewer on http://localhost:3007 | Inventory on http://localhost:3008');
    } catch (err) {
      console.log('Viewer packages not installed. Run: npm install prismarine-viewer mineflayer-web-inventory');
    }
  }

  // Stream bot stats, nearby entities (for 2D radar), and inventory every 500ms
  setInterval(() => {
    if (!bot.entity) return;

    const entities = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && (e.type === 'player' || e.type === 'mob'))
      .map((e) => ({
        name: e.username || e.name || 'entity',
        type: e.type,
        dx: +(e.position.x - bot.entity.position.x).toFixed(1),
        dz: +(e.position.z - bot.entity.position.z).toFixed(1),
      }))
      .filter((e) => Math.abs(e.dx) <= 40 && Math.abs(e.dz) <= 40);

    const inventory = bot.inventory.items().map((item) => ({
      name: item.displayName || item.name,
      count: item.count,
      slot: item.slot,
    }));

    io.emit('stats', {
      health: bot.health,
      food: bot.food,
      yaw: bot.entity.yaw,
      pos: {
        x: bot.entity.position.x.toFixed(1),
        y: bot.entity.position.y.toFixed(1),
        z: bot.entity.position.z.toFixed(1),
      },
      entities,
      inventory,
    });
  }, 500);
});

// Forward Minecraft chat to your web browser
bot.on('chat', (username, message) => {
  io.emit('chat', { username, message });
});

bot.on('kicked', (reason) => console.log('Kicked:', reason));
bot.on('error', (err) => console.log('Error:', err));

// Handle controls from the web browser
io.on('connection', (socket) => {
  console.log('Web controller connected');

  // Movement (forward, back, left, right, jump, sneak, sprint)
  socket.on('control', ({ state, active }) => {
    if (bot.entity) {
      bot.setControlState(state, active);
    }
  });

  // Look around (yaw/pitch in radians)
  socket.on('look', ({ yaw, pitch }) => {
    if (bot.entity) {
      bot.look(yaw, pitch, true);
    }
  });

  // Left-click: Attack nearest entity or dig targeted block
  socket.on('attack', async () => {
    if (!bot.entity) return;
    const entity = bot.nearestEntity((e) => e.type === 'mob' || e.type === 'player');
    if (entity && bot.entity.position.distanceTo(entity.position) < 4) {
      bot.attack(entity);
      return;
    }
    const block = bot.blockAtCursor(5);
    if (block && bot.canDigBlock(block)) {
      try {
        await bot.dig(block);
      } catch (err) {
        console.log('Dig error:', err.message);
      }
    }
  });

  // Right-click: Activate block or use held item
  socket.on('use', async () => {
    if (!bot.entity) return;
    const block = bot.blockAtCursor(5);
    if (block) {
      try {
        await bot.activateBlock(block);
        return;
      } catch {}
    }
    bot.activateItem();
  });

  // Select hotbar slot (0-8)
  socket.on('slot', (slot) => {
    if (bot.entity) {
      bot.setQuickBarSlot(slot);
    }
  });

  // Send chat message or command
  socket.on('chat', (msg) => {
    if (msg && msg.trim()) {
      bot.chat(msg);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Control panel running on http://localhost:${PORT}`);
});
