'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  ...(process.env.CORS_ORIGIN ? { cors: { origin: process.env.CORS_ORIGIN.split(',').map(x => x.trim()), methods: ['GET', 'POST'] } } : {}),
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e5
});

const PORT = Number(process.env.PORT) || 3000;
const rooms = new Map();
const SUITS = [
  { symbol: '♠', color: 'black' },
  { symbol: '♥', color: 'red' },
  { symbol: '♦', color: 'red' },
  { symbol: '♣', color: 'black' }
];
const RANKS = ['2','3','4','5','6','7','8','9','10','J','Q','K','A'];
const VALUE = { '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'10':10,J:11,Q:12,K:13,A:14 };
const RECONNECT_GRACE_MS = 10 * 60 * 1000;

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'mendicot-online', rooms: rooms.size }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

function randomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  return code;
}
function makeToken() { return crypto.randomBytes(32).toString('hex'); }
function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/[<>\u0000-\u001f]/g, '').slice(0, 20);
}
function validCount(value) { return [4, 6, 8].includes(Number(value)); }
function emitRoomError(socket, message) { socket.emit('room:error', { message }); }
function emitGameError(socket, message) { socket.emit('game:error', { message }); }
function roomOf(socket, code) {
  const room = rooms.get(String(code || '').toUpperCase());
  if (!room) return null;
  const player = room.players.find(p => p && p.socketId === socket.id);
  return player ? { room, player } : null;
}
function roomPlayers(room) { return room.players.filter(Boolean); }
function lobbyPayload(room) {
  return {
    roomCode: room.code,
    playerCount: room.playerCount,
    started: room.started,
    players: roomPlayers(room).map(p => ({ seat: p.seat, name: p.name, isHost: p.id === room.hostId, connected: !!p.connected }))
  };
}
function broadcastLobby(room) { io.to(room.code).emit('room:lobby', lobbyPayload(room)); }
function teamForSeat(seat) { return seat % 2 === 0 ? 'A' : 'B'; }
function totalTricks(count) { return count === 4 ? 13 : count === 6 ? 8 : 6; }
function shuffledDeck(count) {
  const cards = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      if (count > 4 && rank === '2') continue;
      cards.push({ id: rank + suit.symbol, rank, suit: suit.symbol, color: suit.color });
    }
  }
  for (let i = cards.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}
function makeRoomPlayer(name, seat, token, socket) {
  return { id: crypto.randomUUID(), name, seat, token, socketId: socket.id, connected: true, disconnectedAt: null, hand: [] };
}
function sendSnapshot(room, player, eventName = 'game:state') {
  if (!room.game || !player || !player.socketId) return;
  const game = room.game;
  const payload = {
    roomCode: room.code,
    playerCount: room.playerCount,
    trumpMode: room.trumpMode,
    current: game.current,
    trick: game.trick.map(x => ({ playerId: x.seat, card: x.card })),
    leadSuit: game.leadSuit,
    trumpSuit: game.trumpSuit,
    trumpEstablished: game.trumpEstablished,
    hukumReveal: game.hukumReveal,
    completedTricks: game.completedTricks,
    scores: game.scores,
    phase: game.phase,
    lastTrickWinner: game.lastTrickWinner,
    message: game.message,
    players: room.players.map(p => p ? ({
      seat: p.seat,
      name: p.name,
      team: teamForSeat(p.seat),
      connected: !!p.connected,
      handCount: p.hand.length,
      hand: p.id === player.id ? p.hand : []
    }) : null)
  };
  // Do not serialize empty/unoccupied seats: a started room always has every seat filled.
  payload.players = payload.players.filter(Boolean);
  io.to(player.socketId).emit(eventName, payload);
}
function broadcastGame(room, eventName = 'game:state') {
  for (const player of roomPlayers(room)) if (player.connected && player.socketId) sendSnapshot(room, player, eventName);
}
function broadcastConnectionState(room) {
  if (room.started && room.game) broadcastGame(room);
  else broadcastLobby(room);
}
function cardBeats(candidate, incumbent, game) {
  const c = candidate.card, b = incumbent.card;
  const cTrump = !!game.trumpSuit && c.suit === game.trumpSuit;
  const bTrump = !!game.trumpSuit && b.suit === game.trumpSuit;
  if (cTrump !== bTrump) return cTrump;
  if (cTrump && bTrump) return VALUE[c.rank] > VALUE[b.rank];
  const cLed = c.suit === game.leadSuit, bLed = b.suit === game.leadSuit;
  if (cLed !== bLed) return cLed;
  if (cLed && bLed) return VALUE[c.rank] > VALUE[b.rank];
  return false;
}
function scoreResult(room) {
  const A = room.game.scores.A, B = room.game.scores.B;
  let winner = null, result = '';
  if (A.tens >= 3) { winner = 'A'; result = A.tens === 4 ? 'MENDICOT! Team A collected all four tens.' : `Team A wins with ${A.tens} tens.`; }
  else if (B.tens >= 3) { winner = 'B'; result = B.tens === 4 ? 'MENDICOT! Team B collected all four tens.' : `Team B wins with ${B.tens} tens.`; }
  else if (A.tens === 2 && B.tens === 2) {
    if (A.tricks > B.tricks) { winner = 'A'; result = 'Both teams collected two tens. Team A wins on tricks.'; }
    else if (B.tricks > A.tricks) { winner = 'B'; result = 'Both teams collected two tens. Team B wins on tricks.'; }
    else result = 'Both teams collected two tens and the same number of tricks. The game is a draw.';
  } else if (A.tricks > B.tricks) { winner = 'A'; result = 'Team A wins on tricks.'; }
  else if (B.tricks > A.tricks) { winner = 'B'; result = 'Team B wins on tricks.'; }
  else result = 'The game is a draw.';
  const total = totalTricks(room.playerCount);
  const whitewash = !!winner && room.game.scores[winner].tricks === total;
  const details = `${result}\n\nTeam A: ${A.tens} tens, ${A.tricks} tricks\nTeam B: ${B.tens} tens, ${B.tricks} tricks${whitewash ? `\n\n★ WHITEWASH! Team ${winner} won all ${total} tricks.` : ''}`;
  return { winner, title: winner ? `🏆 Team ${winner} Wins!` : 'Game Draw!', details };
}
function finishGame(room) {
  const game = room.game;
  game.phase = 'finished';
  const result = scoreResult(room);
  game.message = result.title;
  for (const player of roomPlayers(room)) {
    if (!player.connected || !player.socketId) continue;
    sendSnapshot(room, player, 'game:state');
    io.to(player.socketId).emit('game:finished', { title: result.title, details: result.details, snapshot: snapshotFor(room, player) });
  }
}
function snapshotFor(room, player) {
  const g = room.game;
  return {
    roomCode: room.code, playerCount: room.playerCount, trumpMode: room.trumpMode,
    current: g.current, trick: g.trick.map(x => ({ playerId: x.seat, card: x.card })), leadSuit: g.leadSuit,
    trumpSuit: g.trumpSuit, trumpEstablished: g.trumpEstablished, hukumReveal: g.hukumReveal,
    completedTricks: g.completedTricks, scores: g.scores, phase: g.phase,
    lastTrickWinner: g.lastTrickWinner, message: g.message,
    players: room.players.filter(Boolean).map(p => ({ seat:p.seat,name:p.name,team:teamForSeat(p.seat),connected:!!p.connected,handCount:p.hand.length,hand:p.id===player.id?p.hand:[] }))
  };
}
function advanceAfterTrick(room) {
  const game = room.game;
  if (!game || game.phase !== 'trickComplete') return;
  if (game.completedTricks >= totalTricks(room.playerCount)) { finishGame(room); return; }
  game.trick = [];
  game.leadSuit = null;
  game.phase = 'playing';
  game.message = `${room.players[game.current].name} leads the next trick.`;
  broadcastGame(room);
}
function startGame(room) {
  const deck = shuffledDeck(room.playerCount);
  const hands = Array.from({ length: room.playerCount }, () => []);
  deck.forEach((card, i) => hands[i % room.playerCount].push(card));
  room.players.forEach((p, i) => { p.hand = hands[i]; });
  const first = crypto.randomInt(room.playerCount);
  room.game = {
    current: first, trick: [], leadSuit: null, trumpSuit: null, trumpEstablished: false,
    hukumReveal: null, completedTricks: 0, scores: { A: { tens: 0, tricks: 0 }, B: { tens: 0, tricks: 0 } },
    phase: 'playing', lastTrickWinner: null, message: `${room.players[first].name} plays first.`, transitionTimer: null
  };
  room.started = true;
  broadcastGame(room, 'game:started');
}
function playCard(room, player, cardId) {
  const game = room.game;
  if (!game || game.phase !== 'playing') return { ok: false, message: 'The game is not accepting moves right now.' };
  if (game.current !== player.seat) return { ok: false, message: 'It is not your turn.' };
  if (typeof cardId !== 'string' || cardId.length > 8) return { ok: false, message: 'Invalid card selection.' };
  const card = player.hand.find(c => c.id === cardId);
  if (!card) return { ok: false, message: 'That card is not in your hand.' };
  const hasLead = game.leadSuit !== null;
  const matching = hasLead ? player.hand.filter(c => c.suit === game.leadSuit) : [];
  if (hasLead && matching.length && card.suit !== game.leadSuit) return { ok: false, message: 'You must follow the leading suit.' };
  const isFirst = game.trick.length === 0;
  const wasVoid = hasLead && matching.length === 0;
  const isCut = hasLead && card.suit !== game.leadSuit;
  if (isFirst) game.leadSuit = card.suit;
  if (wasVoid && isCut && !game.trumpEstablished) {
    if (room.trumpMode === 'cut') {
      game.trumpSuit = card.suit;
      game.trumpEstablished = true;
      game.hukumReveal = { id: 'CUT-' + card.id, rank: card.rank, suit: card.suit, color: card.color, isReserveIndicator: false };
      game.message = `Cut Hukum established by ${player.name}: ${card.rank}${card.suit}`;
    } else if (room.trumpMode === 'closed') {
      const selected = SUITS[crypto.randomInt(SUITS.length)];
      game.trumpSuit = selected.symbol;
      game.trumpEstablished = true;
      game.hukumReveal = { id: 'HUKUM-' + selected.symbol, rank: 'HUKUM', suit: selected.symbol, color: selected.color, isReserveIndicator: true };
      game.message = `The system has revealed the Closed Hukum: ${selected.symbol}`;
    }
  }
  player.hand = player.hand.filter(c => c.id !== cardId);
  game.trick.push({ seat: player.seat, card });
  if (game.trick.length === room.playerCount) {
    let winning = game.trick[0];
    for (let i = 1; i < game.trick.length; i++) if (cardBeats(game.trick[i], winning, game)) winning = game.trick[i];
    const winner = room.players[winning.seat];
    game.scores[teamForSeat(winner.seat)].tricks++;
    game.scores[teamForSeat(winner.seat)].tens += game.trick.filter(x => x.card.rank === '10').length;
    game.current = winner.seat;
    game.lastTrickWinner = winner.seat;
    game.completedTricks++;
    game.phase = 'trickComplete';
    game.message = `${winner.name} wins the trick!`;
    broadcastGame(room);
    clearTimeout(game.transitionTimer);
    game.transitionTimer = setTimeout(() => advanceAfterTrick(room), 2200);
  } else {
    game.current = (game.current - 1 + room.playerCount) % room.playerCount;
    game.message = `${room.players[game.current].name}'s turn.`;
    broadcastGame(room);
  }
  return { ok: true };
}
function removeFromLobby(room, player) {
  room.players[player.seat] = null;
  if (room.hostId === player.id) {
    const next = roomPlayers(room)[0];
    room.hostId = next ? next.id : null;
  }
  if (!roomPlayers(room).length) { rooms.delete(room.code); return; }
  broadcastLobby(room);
}
function bindPlayerToSocket(socket, room, player) {
  player.socketId = socket.id;
  player.connected = true;
  player.disconnectedAt = null;
  socket.join(room.code);
  socket.data.roomCode = room.code;
  socket.data.playerId = player.id;
}

io.on('connection', socket => {
  socket.on('room:create', data => {
    const name = cleanName(data?.name);
    if (!name) return emitRoomError(socket, 'Enter a valid player name.');
    if (!validCount(data?.playerCount)) return emitRoomError(socket, 'Choose 4, 6 or 8 players.');
    const trumpMode = data?.trumpMode === 'cut' ? 'cut' : 'closed';
    const code = randomCode();
    const token = makeToken();
    const room = { code, playerCount: Number(data.playerCount), trumpMode, players: Array(Number(data.playerCount)).fill(null), hostId: null, started: false, game: null };
    const player = makeRoomPlayer(name, 0, token, socket);
    room.players[0] = player; room.hostId = player.id; rooms.set(code, room);
    bindPlayerToSocket(socket, room, player);
    socket.emit('room:created', { roomCode: code, playerId: player.id, seat: 0, token, isHost: true, playerCount: room.playerCount, trumpMode });
    broadcastLobby(room);
  });

  socket.on('room:join', data => {
    const code = String(data?.roomCode || '').toUpperCase();
    const room = rooms.get(code);
    const name = cleanName(data?.name);
    if (!name) return emitRoomError(socket, 'Enter a valid player name.');
    if (!room) return emitRoomError(socket, 'Room not found. Check the code and try again.');
    if (room.started) return emitRoomError(socket, 'This game has already started. Reconnect using the original device/session token.');
    if (roomPlayers(room).length >= room.playerCount) return emitRoomError(socket, 'This room is full.');
    const seat = room.players.findIndex(p => p === null);
    const token = makeToken();
    const player = makeRoomPlayer(name, seat, token, socket);
    room.players[seat] = player;
    bindPlayerToSocket(socket, room, player);
    socket.emit('room:joined', { roomCode: code, playerId: player.id, seat, token, isHost: player.id === room.hostId, playerCount: room.playerCount, trumpMode: room.trumpMode });
    broadcastLobby(room);
  });

  socket.on('room:reconnect', data => {
    const code = String(data?.roomCode || '').toUpperCase();
    const room = rooms.get(code);
    if (!room || typeof data?.token !== 'string') return emitRoomError(socket, 'No reconnectable room was found.');
    const player = roomPlayers(room).find(p => p.token === data.token);
    if (!player) return emitRoomError(socket, 'Reconnect token is not valid for this room.');
    bindPlayerToSocket(socket, room, player);
    socket.emit('room:joined', { roomCode: code, playerId: player.id, seat: player.seat, token: player.token, isHost: player.id === room.hostId, playerCount: room.playerCount, trumpMode: room.trumpMode });
    if (room.started && room.game) broadcastGame(room);
    else broadcastLobby(room);
  });

  socket.on('room:requestLobby', data => {
    const found = roomOf(socket, data?.roomCode);
    if (!found) return emitRoomError(socket, 'You are not a member of this room.');
    socket.emit('room:lobby', lobbyPayload(found.room));
  });

  socket.on('room:start', data => {
    const found = roomOf(socket, data?.roomCode);
    if (!found) return emitRoomError(socket, 'You are not in this room.');
    const { room, player } = found;
    if (player.id !== room.hostId) return emitRoomError(socket, 'Only the host can start the game.');
    if (room.started) return emitRoomError(socket, 'The game has already started.');
    if (!validCount(data?.playerCount) || Number(data.playerCount) !== room.playerCount) return emitRoomError(socket, 'Player count is fixed when the room is created.');
    if (!['closed','cut'].includes(data?.trumpMode)) return emitRoomError(socket, 'Choose Closed Hukum or Cut Hukum.');
    if (roomPlayers(room).length !== room.playerCount || room.players.some(p => !p || !p.connected)) return emitRoomError(socket, 'Every seat must be filled by a connected player before starting.');
    room.trumpMode = data.trumpMode;
    startGame(room);
  });

  socket.on('game:play', data => {
    const found = roomOf(socket, data?.roomCode);
    if (!found) return emitGameError(socket, 'You are not a member of this room.');
    const result = playCard(found.room, found.player, data?.cardId);
    if (!result.ok) emitGameError(socket, result.message);
  });

  socket.on('room:leave', data => {
    const found = roomOf(socket, data?.roomCode);
    if (!found) return socket.emit('room:left');
    const { room, player } = found;
    socket.leave(room.code);
    player.socketId = null; player.connected = false;
    if (!room.started || room.game?.phase === 'finished') removeFromLobby(room, player);
    else broadcastGame(room);
    socket.emit('room:left');
  });

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const player = roomPlayers(room).find(p => p.socketId === socket.id);
    if (!player) return;
    player.connected = false; player.socketId = null; player.disconnectedAt = Date.now();
    broadcastConnectionState(room);
    setTimeout(() => {
      const currentRoom = rooms.get(code);
      if (!currentRoom) return;
      const currentPlayer = roomPlayers(currentRoom).find(p => p.id === player.id);
      if (!currentPlayer || currentPlayer.connected || Date.now() - currentPlayer.disconnectedAt < RECONNECT_GRACE_MS) return;
      if (!currentRoom.started) removeFromLobby(currentRoom, currentPlayer);
      // In an active game, retain the seat and cards until the room ends; no opponent can take them.
    }, RECONNECT_GRACE_MS + 100);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Mendicot Online server listening on http://localhost:${PORT}`);
});

// Graceful shutdown: stop pending trick timers and close the HTTP/socket server.
function shutdown() {
  for (const room of rooms.values()) if (room.game?.transitionTimer) clearTimeout(room.game.transitionTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
