# mc-web-bot

Browser-controlled Minecraft bot built with Node.js, Mineflayer, Express, and Socket.IO.

## Files Included
- `server.js` – Backend bot logic, Socket.IO controller, `/ping` keep-alive route, and optional local 3D/inventory viewers.
- `public/index.html` – Browser control dashboard (`WASD`, `Space`, `Shift`, `Ctrl`, look controls, hotbar, attack/use, chat, stats).
- `package.json` – Dependencies and `npm start` script.
- `.gitignore` – Excludes `node_modules/` and `.env` from Git.

## Run Locally (with 3D Viewer & Inventory)
1. Install dependencies:
   ```bash
   npm install
   npm install prismarine-viewer mineflayer-web-inventory
   ```
2. Set your server details and start (Windows Command Prompt):
   ```cmd
   set MC_HOST=YOUR_SERVER_IP
   set MC_PORT=25565
   set MC_USERNAME=WebBot
   set MC_VERSION=1.21.11
   set ENABLE_VIEWER=true
   npm start
   ```
3. Open `http://localhost:3000` in your browser.

## Deploy to Render (24/7)
1. Upload this folder to a GitHub repository.
2. On Render, create a **Web Service** linked to that repo:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
3. Add these **Environment Variables**:
   - `MC_HOST` = your server IP
   - `MC_PORT` = your server port (e.g., `25565`)
   - `MC_USERNAME` = bot name (e.g., `WebBot`)
   - `MC_VERSION` = `1.21.11`
4. Keep it awake by pinging `https://YOUR-RENDER-URL.onrender.com/ping` every 5–10 minutes with UptimeRobot or cron-job.org.
