const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname)));

const rooms = new Map();

function generateCode() {
  let code;
  do { code = String(Math.floor(1000 + Math.random() * 9000)); }
  while (rooms.has(code));
  return code;
}

function createRoom(code, ws) {
  return {
    code,
    state: 'WAITING',
    players: [ws, null],
    tossChoices: [null, null],
    tossWinner: null,
    batter: null,
    bowler: null,
    innings: 1,
    scores: [0, 0],
    target: null,
    ballNumbers: [null, null],
    ballHistory: [],
    hasBot: false,
    botIndex: null,
    botActionPending: false,
  };
}

function opp(i) { return i === 0 ? 1 : 0; }

function sendTo(ws, data) {
  if (!ws || ws.isBot) return;
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function broadcast(room, data) {
  room.players.forEach(ws => sendTo(ws, data));
}

// ─── BOT ──────────────────────────────────────────────────────────────────────

function createBot(room) {
  return { isBot: true, _room: room };
}

function scheduleBotAction(room) {
  if (!room.hasBot) return;
  if (room.botActionPending) return;
  room.botActionPending = true;

  setTimeout(() => {
    room.botActionPending = false;
    if (!rooms.has(room.code)) return;

    const botIdx = room.botIndex;

    if (room.state === 'TOSS') {
      if (room.tossChoices[botIdx] !== null) return;
      const choices = ['heads', 'tails'];
      room.tossChoices[botIdx] = choices[Math.floor(Math.random() * 2)];
      if (room.tossChoices[0] !== null && room.tossChoices[1] !== null) {
        handleTossResult(room);
      }

    } else if (room.state === 'BAT_BOWL_CHOICE' && room.tossWinner === botIdx) {
      const pick = Math.random() < 0.5 ? 'bat' : 'bowl';
      if (pick === 'bat') { room.batter = botIdx; room.bowler = opp(botIdx); }
      else { room.bowler = botIdx; room.batter = opp(botIdx); }
      startInnings(room);

    } else if (room.state === 'BATTING') {
      if (room.ballNumbers[botIdx] !== null) return;
      room.ballNumbers[botIdx] = Math.floor(Math.random() * 7);
      if (room.ballNumbers[0] !== null && room.ballNumbers[1] !== null) {
        processBall(room);
      }
    }
  }, 900 + Math.random() * 600);
}

// ─── GAME LOGIC ───────────────────────────────────────────────────────────────

function handleTossResult(room) {
  const coin = Math.random() < 0.5 ? 'heads' : 'tails';
  const p0wins = room.tossChoices[0] === coin;
  const p1wins = room.tossChoices[1] === coin;
  let winner;
  if (p0wins && !p1wins) winner = 0;
  else if (p1wins && !p0wins) winner = 1;
  else winner = Math.random() < 0.5 ? 0 : 1;

  room.tossWinner = winner;
  room.state = 'BAT_BOWL_CHOICE';

  broadcast(room, { type: 'toss_result', winner: winner + 1, coin });

  if (room.hasBot && winner === room.botIndex) {
    scheduleBotAction(room);
  } else {
    sendTo(room.players[winner], { type: 'choose_bat_bowl' });
  }
}

function startInnings(room) {
  room.state = 'BATTING';
  room.ballNumbers = [null, null];
  room.ballHistory = [];

  const setterIdx = opp(room.batter);
  const target = room.innings === 2 ? room.scores[setterIdx] + 1 : null;
  room.target = target;

  broadcast(room, { type: 'innings_start', batter: room.batter + 1, target });

  if (room.hasBot) scheduleBotAction(room);
}

function processBall(room) {
  const bIdx = room.batter;
  const wIdx = room.bowler;
  const bNum = room.ballNumbers[bIdx];
  const wNum = room.ballNumbers[wIdx];

  const isWicket = bNum === wNum;
  const runs = isWicket ? 0 : bNum;
  if (!isWicket) room.scores[bIdx] += runs;

  room.ballHistory.push({ batter: bNum, bowler: wNum, isWicket, runs });

  broadcast(room, {
    type: 'ball_result',
    batterNumber: bNum,
    bowlerNumber: wNum,
    runs,
    isWicket,
    batterScore: room.scores[bIdx],
    bowlerScore: room.scores[wIdx],
  });

  room.ballNumbers = [null, null];

  if (isWicket) {
    setTimeout(() => { if (rooms.has(room.code)) endInnings(room); }, 2300);
  } else if (room.innings === 2 && room.scores[bIdx] >= room.target) {
    setTimeout(() => { if (rooms.has(room.code)) endGame(room); }, 2300);
  } else {
    if (room.hasBot) scheduleBotAction(room);
  }
}

function endInnings(room) {
  if (room.innings === 1) {
    const score = room.scores[room.batter];
    const target = score + 1;
    room.state = 'INNINGS_BREAK';
    broadcast(room, { type: 'innings_end', score, target });

    const tmp = room.batter;
    room.batter = room.bowler;
    room.bowler = tmp;
    room.innings = 2;

    setTimeout(() => { if (rooms.has(room.code)) startInnings(room); }, 3500);
  } else {
    endGame(room);
  }
}

function endGame(room) {
  room.state = 'RESULT';
  const chaser = room.batter;
  const setter = opp(chaser);
  const cScore = room.scores[chaser];
  const sScore = room.scores[setter];

  let winner;
  if (cScore > sScore) winner = chaser + 1;
  else if (cScore === sScore) winner = 'tie';
  else winner = setter + 1;

  broadcast(room, { type: 'game_over', winner, scores: { p1: room.scores[0], p2: room.scores[1] } });
}

// ─── WEBSOCKET ────────────────────────────────────────────────────────────────

wss.on('connection', (ws) => {
  ws.playerIndex = null;
  ws.roomCode = null;
  ws.alive = true;

  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const { type } = msg;

    if (type === 'create_room') {
      const code = generateCode();
      const room = createRoom(code, ws);
      rooms.set(code, room);
      ws.playerIndex = 0;
      ws.roomCode = code;
      sendTo(ws, { type: 'room_created', code, playerId: 1 });
      return;
    }

    if (type === 'play_vs_bot') {
      const code = generateCode();
      const room = createRoom(code, ws);
      const bot = createBot(room);
      room.players[1] = bot;
      room.hasBot = true;
      room.botIndex = 1;
      room.state = 'TOSS';
      rooms.set(code, room);
      ws.playerIndex = 0;
      ws.roomCode = code;
      sendTo(ws, { type: 'room_created', code, playerId: 1, vsBot: true });
      setTimeout(() => {
        if (!rooms.has(code)) return;
        sendTo(ws, { type: 'game_start' });
      }, 400);
      return;
    }

    if (type === 'join_room') {
      const code = String(msg.code).trim();
      const room = rooms.get(code);
      if (!room) { sendTo(ws, { type: 'error', message: 'Room not found.' }); return; }
      if (room.players[1] !== null) { sendTo(ws, { type: 'error', message: 'Room is full.' }); return; }
      room.players[1] = ws;
      ws.playerIndex = 1;
      ws.roomCode = code;
      room.state = 'TOSS';
      sendTo(ws, { type: 'room_joined', playerId: 2 });
      broadcast(room, { type: 'game_start' });
      return;
    }

    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room) return;
    const pidx = ws.playerIndex;

    if (type === 'toss_choice') {
      if (room.state !== 'TOSS') return;
      if (room.tossChoices[pidx] !== null) return;
      room.tossChoices[pidx] = msg.choice;
      if (room.hasBot && room.tossChoices[room.botIndex] === null) {
        scheduleBotAction(room);
      }
      if (room.tossChoices[0] !== null && room.tossChoices[1] !== null) {
        handleTossResult(room);
      }
      return;
    }

    if (type === 'bat_bowl_choice') {
      if (room.state !== 'BAT_BOWL_CHOICE') return;
      if (pidx !== room.tossWinner) return;
      if (msg.choice === 'bat') { room.batter = pidx; room.bowler = opp(pidx); }
      else { room.bowler = pidx; room.batter = opp(pidx); }
      startInnings(room);
      return;
    }

    if (type === 'play_number') {
      if (room.state !== 'BATTING') return;
      if (room.ballNumbers[pidx] !== null) return;
      const num = parseInt(msg.number);
      if (isNaN(num) || num < 0 || num > 6) return;
      room.ballNumbers[pidx] = num;
      if (room.hasBot && room.ballNumbers[room.botIndex] === null) {
        scheduleBotAction(room);
      }
      if (room.ballNumbers[0] !== null && room.ballNumbers[1] !== null) {
        processBall(room);
      }
      return;
    }
  });

  ws.on('close', () => {
    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room) return;
    const opponentWs = room.players[opp(ws.playerIndex)];
    if (opponentWs && !opponentWs.isBot) sendTo(opponentWs, { type: 'opponent_disconnected' });
    rooms.delete(ws.roomCode);
  });
});

const pingInterval = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.alive) { ws.terminate(); return; }
    ws.alive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => clearInterval(pingInterval));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`⚡ Hand Cricket on http://localhost:${PORT}`));
