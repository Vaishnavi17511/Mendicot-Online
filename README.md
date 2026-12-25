# Mendicot Online

An online multiplayer version of the supplied Mendicot Royal Edition. It keeps the existing browser game for **Play Against Computer** and **Local Multiplayer**, and adds private online rooms using Node.js, Express and Socket.IO.

## Requirements

- Node.js 18 or newer (Node.js 20 LTS or newer is recommended)
- npm
- A network connection for Socket.IO's browser client library and for friends connecting over the internet

## Project structure

```text
Mendicot-Online/
├── public/
│   └── index.html
├── server.js
├── package.json
└── README.md
```

## Run locally (PowerShell)

1. Extract the project folder.
2. Open PowerShell and change into it:

   ```powershell
   cd path\to\Mendicot-Online
   ```

3. Install dependencies:

   ```powershell
   npm install
   ```

4. Start the server:

   ```powershell
   npm start
   ```

5. Open `http://localhost:3000` in your browser.
6. To test multiple players on one computer, open separate browser windows or private/incognito windows. Create a room in one window and join using the six-character code in the others. A room can have 4, 6 or 8 players, and the host can start only when every seat is occupied by a connected player.
7. Run the automated Socket.IO integration test (after dependencies have installed):

   ```powershell
   npm test
   ```

   It exercises room creation/joining, a full four-player deal, private hands, out-of-turn rejection, reconnecting a seat, card play, trick progression and game completion.

## Test on phones and other devices on the same Wi-Fi

1. Find the computer's LAN IPv4 address in PowerShell:

   ```powershell
   ipconfig
   ```

   Look for the active Wi-Fi adapter's `IPv4 Address` (for example, `192.168.1.25`).
2. Allow Node.js through Windows Defender Firewall for **Private networks**, or add an inbound TCP rule for port `3000`.
3. On each phone/laptop connected to the same Wi-Fi, open `http://YOUR-LAN-IP:3000` (replace the example IP with your computer's address).
4. Create a room and share its code. These devices must be on the same local network for this test.

## Let friends play from anywhere

The server must be deployed to a public host. A static website host alone is not enough because Socket.IO requires a running Node.js process and WebSocket support.

1. Push the entire `Mendicot-Online` folder to a Git repository.
2. Create a **Node.js web service** on a hosting provider that supports persistent Node processes and WebSockets (for example, Render, Railway, Fly.io, or a VPS).
3. Set the build/install command to `npm install` and the start command to `npm start`.
4. Configure the service to expose its assigned HTTP port. The app reads `process.env.PORT` automatically and binds to `0.0.0.0`.
5. Enable HTTPS on the public service. The Socket.IO client uses the same origin as the page, so it will connect securely through `https://your-domain` without changing the client URL.
6. Share the public HTTPS URL with friends. One player creates a room; the others enter the six-character room code.

For a VPS, install Node.js 20+, run `npm install --production`, start with a process manager such as `pm2`, and put Nginx/Caddy in front with HTTPS and WebSocket proxying enabled. Open only ports 80/443 publicly; keep the Node port private behind the reverse proxy.

## Online game rules and security model

- The server creates and shuffles the deck, deals each card once, assigns fixed seats and determines the first player.
- The turn order moves anticlockwise (seat index decrements, wrapping around).
- The server checks that the socket belongs to the room, it is that seat's turn, the requested card belongs to that player's hand, and the player follows suit whenever possible.
- The server alone applies Closed Hukum / Cut Hukum, evaluates tricks, awards tens and tricks, and declares the result.
- Each `game:state` message is sent separately to each player. The recipient receives their own hand; every opponent's payload contains only their hand count and no card objects.
- Closed Hukum uses the same non-playable suit-indicator concept as the supplied local game. Cut Hukum reveals the actual off-suit card that established trump.
- A reconnect token is stored in the browser's local storage. In the lobby, a disconnected seat is held for ten minutes. During an active game, the same seat and hand remain reserved until the game ends; when the same browser reconnects, it can resume. Keep the same browser profile and do not clear site data to use this automatic reconnect.

## Important operational notes

- Room/game state is held in server memory. Restarting or redeploying the server ends active rooms. For a production service that must survive server restarts or run multiple server instances, add a persistent store (for example Redis) and Socket.IO's Redis adapter.
- In the lobby, disconnected seats are reserved for ten minutes before being released. In a running game, a disconnected player's seat and cards remain reserved until the game ends; the game waits for that player to reconnect before their turn can proceed.
- Use HTTPS in production. Do not expose the Node process directly without TLS/reverse-proxy protection, rate limiting and monitoring.
- The host chooses the player count when creating the room. It cannot be changed after another player has joined; create a new room to change it.
- The browser's old bot and local modes continue to use the original client-side rules. Online mode is separate and server-authoritative.

## Health check

Open `https://your-host/health` (or `http://localhost:3000/health` locally). A healthy response looks like:

```json
{"ok":true,"service":"mendicot-online","rooms":0}
```
