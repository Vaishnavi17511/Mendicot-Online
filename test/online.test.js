'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ['server.js'], { cwd: require('node:path').join(__dirname, '..'), env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
function client() { return io(BASE, { transports: ['websocket'], reconnection: false, timeout: 5000 }); }
function once(socket, event, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, handler); reject(new Error(`Timed out waiting for ${event}`)); }, timeout);
    const handler = data => { clearTimeout(timer); resolve(data); };
    socket.once(event, handler);
  });
}
async function connect(s) { await once(s, 'connect'); }
async function main() {
  const players = [];
  try {
    await sleep(500);
    const host = client(); players.push(host); await connect(host);
    const createdP = once(host, 'room:created'); host.emit('room:create', { name: 'Host', playerCount: 4, trumpMode: 'closed' });
    const created = await createdP;
    const code = created.roomCode;
    const others = [];
    const joinedTokens = [];
    for (let i = 1; i < 4; i++) {
      const s = client(); players.push(s); others.push(s); await connect(s);
      const joinedP = once(s, 'room:joined'); s.emit('room:join', { name: `Player${i+1}`, roomCode: code }); const joined = await joinedP; joinedTokens.push(joined.token);
    }
    const lobbyP = once(host, 'room:lobby'); host.emit('room:requestLobby', { roomCode: code });
    const lobby = await lobbyP;
    assert.equal(lobby.players.length, 4, 'four players join lobby');
    const startPromises = players.map(s => once(s, 'game:started'));
    host.emit('room:start', { roomCode: code, playerCount: 4, trumpMode: 'closed' });
    const initial = await Promise.all(startPromises);
    const first = initial[0];
    assert.equal(first.players.length, 4, 'all seats are visible');
    assert.equal(first.players.reduce((n,p)=>n+p.handCount,0), 52, '52 cards dealt');
    for (let i=0;i<4;i++) {
      const own = initial[i].players[i].hand;
      assert.equal(own.length, 13, 'each player receives 13 private cards');
      for (let j=0;j<4;j++) if(i!==j) assert.equal(initial[i].players[j].hand.length,0,'opponents cards are not sent');
    }
    // Check server rejects an out-of-turn request.
    const activeSeat = initial[0].current;
    const wrongSeat = (activeSeat + 1) % 4;
    const wrongError = once(players[wrongSeat], 'game:error');
    players[wrongSeat].emit('game:play', { roomCode: code, cardId: initial[wrongSeat].players[wrongSeat].hand[0].id });
    assert.match((await wrongError).message, /not your turn/i);

    // Reconnect a seat during the game and verify its private hand is restored.
    const reconnectSeat = (activeSeat + 2) % 4;
    const reconnectToken = reconnectSeat === 0 ? created.token : null;
    // Joining tokens are captured below for seats 1-3.
    const seatTokens = [created.token, ...joinedTokens];
    const preservedHand = initial[reconnectSeat].players[reconnectSeat].hand.map(c=>c.id).sort().join(',');
    const oldSocket = players[reconnectSeat];
    oldSocket.close();
    await sleep(150);
    const replacement = client(); players[reconnectSeat] = replacement; await connect(replacement);
    const rejoinedP = once(replacement, 'room:joined');
    const resumedP = once(replacement, 'game:state');
    replacement.emit('room:reconnect', { roomCode: code, token: seatTokens[reconnectSeat] });
    await rejoinedP;
    const resumed = await resumedP;
    assert.equal(resumed.players[reconnectSeat].hand.map(c=>c.id).sort().join(','), preservedHand, 'reconnect restores the same hand and seat');

    // Play a full game by choosing a legal card from the active player's private snapshot.
    let snapshots = initial;
    snapshots[reconnectSeat] = resumed;
    let sawTrick = false;
    let sawClosedHukum = false;
    let sawWinner = false;
    for (let safety=0; safety<60 && !sawWinner; safety++) {
      const currentSeat = snapshots[0].current;
      const actingSocket = players[currentSeat];
      const actingState = snapshots[currentSeat];
      const hand = actingState.players[currentSeat].hand;
      assert.ok(hand.length > 0, 'active player has private cards');
      const lead = actingState.leadSuit;
      const follow = lead ? hand.filter(c=>c.suit===lead) : [];
      const choice = (follow.length ? follow : hand)[0];
      const updates = players.map(s => once(s, 'game:state', 7000));
      actingSocket.emit('game:play', { roomCode: code, cardId: choice.id });
      snapshots = await Promise.all(updates);
      if (snapshots[0].trumpEstablished && snapshots[0].hukumReveal?.isReserveIndicator) sawClosedHukum = true;
      if (snapshots[0].phase === 'trickComplete') {
        sawTrick = true;
        if (snapshots[0].completedTricks >= 13) {
          const finishEvents = players.map(s => once(s, 'game:finished', 7000));
          const finished = await Promise.all(finishEvents);
          assert.ok(finished.every(x => /Team [AB] Wins|Game Draw/.test(x.title)), 'winner/draw declared to all clients');
          const finalScores = finished[0].snapshot.scores;
          assert.equal(finalScores.A.tens + finalScores.B.tens, 4, 'all four tens are scored');
          assert.equal(finalScores.A.tricks + finalScores.B.tricks, 13, 'all 13 tricks are scored');
          sawWinner = true;
        } else {
          const nextStates = players.map(s => once(s, 'game:state', 7000));
          snapshots = await Promise.all(nextStates);
        }
      }
    }
    assert.ok(sawTrick, 'trick winner processing was reached');
    assert.ok(sawClosedHukum, 'Closed Hukum auto-reveals a non-playable reserve indicator when a player is void');
    assert.ok(sawWinner, 'game reaches a finished state');

    // Leave the completed room, then independently exercise Cut Hukum.
    const leftEvents = players.map(s => once(s, 'room:left'));
    players.forEach(s => s.emit('room:leave', { roomCode: code }));
    await Promise.all(leftEvents);
    const cutCreatedP = once(players[0], 'room:created');
    players[0].emit('room:create', { name: 'CutHost', playerCount: 4, trumpMode: 'cut' });
    const cutRoom = await cutCreatedP;
    for (let i=1;i<4;i++) {
      const joinedP = once(players[i], 'room:joined');
      players[i].emit('room:join', { name: `CutPlayer${i+1}`, roomCode: cutRoom.roomCode });
      await joinedP;
    }
    const cutStart = players.map(s => once(s, 'game:started'));
    players[0].emit('room:start', { roomCode: cutRoom.roomCode, playerCount: 4, trumpMode: 'cut' });
    let cutStates = await Promise.all(cutStart);
    let sawCutHukum = false;
    for (let move=0; move<52 && !sawCutHukum; move++) {
      const seat = cutStates[0].current;
      const hand = cutStates[seat].players[seat].hand;
      const lead = cutStates[seat].leadSuit;
      const follow = lead ? hand.filter(c=>c.suit===lead) : [];
      const chosen = (follow.length ? follow : hand)[0];
      const updates = players.map(s => once(s, 'game:state', 7000));
      players[seat].emit('game:play', { roomCode: cutRoom.roomCode, cardId: chosen.id });
      cutStates = await Promise.all(updates);
      sawCutHukum = cutStates[0].trumpEstablished && cutStates[0].hukumReveal && String(cutStates[0].hukumReveal.id).startsWith('CUT-');
      if (!sawCutHukum && cutStates[0].phase === 'trickComplete') {
        const nextStates = players.map(s => once(s, 'game:state', 7000));
        cutStates = await Promise.all(nextStates);
      }
    }
    assert.ok(sawCutHukum, 'Cut Hukum is established by the actual first off-suit card');
    console.log('PASS: room creation/join, private hands, out-of-turn rejection, reconnect, full closed-Hukum game, scoring, winner declaration and Cut Hukum.');
  } finally {
    for (const s of players) s.close();
    server.kill('SIGTERM');
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
