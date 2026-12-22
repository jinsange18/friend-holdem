const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const SUITS = ['s', 'h', 'd', 'c'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
const RANK_VAL = { '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'T':10,'J':11,'Q':12,'K':13,'A':14 };

function createDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const r of RANKS) deck.push({ rank: r, suit: s, val: RANK_VAL[r] });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function getCombinations(arr, k) {
  if (k === 0) return [[]];
  if (arr.length === 0) return [];
  const [first, ...rest] = arr;
  const withFirst = getCombinations(rest, k - 1).map(c => [first, ...c]);
  const withoutFirst = getCombinations(rest, k);
  return [...withFirst, ...withoutFirst];
}

function evaluate5(cards) {
  const sorted = [...cards].sort((a, b) => b.val - a.val);
  const vals = sorted.map(c => c.val);
  const suits = sorted.map(c => c.suit);
  const isFlush = suits.every(s => s === suits[0]);

  let isStraight = false;
  let straightHigh = 0;
  const uniqueVals = [...new Set(vals)];
  if (uniqueVals.length === 5) {
    if (uniqueVals[0] - uniqueVals[4] === 4) {
      isStraight = true;
      straightHigh = uniqueVals[0];
    } else if (JSON.stringify(uniqueVals) === JSON.stringify([14, 5, 4, 3, 2])) {
      isStraight = true;
      straightHigh = 5;
    }
  }

  const counts = {};
  vals.forEach(v => counts[v] = (counts[v] || 0) + 1);
  const groups = Object.entries(counts)
    .map(([v, c]) => ({ val: Number(v), count: c }))
    .sort((a, b) => b.count - a.count || b.val - a.val);

  if (isFlush && isStraight) return { score: 8000000 + straightHigh, name: straightHigh === 14 ? '로열 플러시' : '스트레이트 플러시' };
  if (groups[0].count === 4) return { score: 7000000 + groups[0].val * 100 + groups[1].val, name: '포카드' };
  if (groups[0].count === 3 && groups[1].count === 2) return { score: 6000000 + groups[0].val * 100 + groups[1].val, name: '풀하우스' };
  if (isFlush) return { score: 5000000 + vals[0]*10000 + vals[1]*1000 + vals[2]*100 + vals[3]*10 + vals[4], name: '플러시' };
  if (isStraight) return { score: 4000000 + straightHigh, name: '스트레이트' };
  if (groups[0].count === 3) return { score: 3000000 + groups[0].val*1000 + groups[1].val*20 + groups[2].val, name: '트리플' };
  if (groups[0].count === 2 && groups[1].count === 2) return { score: 2000000 + groups[0].val*1000 + groups[1].val*20 + groups[2].val, name: '투페어' };
  if (groups[0].count === 2) return { score: 1000000 + groups[0].val*5000 + groups[1].val*200 + groups[2].val*15 + groups[3].val, name: '원페어' };
  return { score: vals[0]*10000 + vals[1]*1000 + vals[2]*100 + vals[3]*10 + vals[4], name: '하이카드' };
}

function evaluate7(cards) {
  if (cards.length < 5) return { score: 0, name: '' };
  const combos = getCombinations(cards, 5);
  let best = { score: -1, name: '' };
  for (const c of combos) {
    const res = evaluate5(c);
    if (res.score > best.score) best = res;
  }
  return best;
}

const rooms = {};

function getOrCreateRoom(roomId) {
  if (!rooms[roomId]) {
    rooms[roomId] = {
      id: roomId,
      hostId: null,
      startingChips: 500000,
      sb: 2000,
      bb: 5000,
      ante: 1000,
      rakePercent: 5,
      rakeCap: 35000,
      noFlopNoDrop: true,
      autoStartNextHand: true,
      autoStartPaused: false,
      autoStartDelayMs: 3500,
      autoStartTimer: null,
      nextHandAt: 0,
      totalRakeCollected: 0,
      handCount: 0,
      seats: Array(10).fill(null),
      spectators: {},
      deck: [],
      communityCards: [],
      pot: 0,
      stage: 'WAITING',
      dealerSeat: -1,
      turnSeat: -1,
      currentBet: 0,
      minRaise: 5000,
      logs: ['방이 생성되었습니다. (2,000/5,000 Ante 1,000 · Rake 5% Cap 35,000)']
    };
  }
  return rooms[roomId];
}

function clearAutoStartTimer(room) {
  if (room.autoStartTimer) {
    clearTimeout(room.autoStartTimer);
    room.autoStartTimer = null;
  }
  room.nextHandAt = 0;
}

function scheduleAutoStart(room) {
  clearAutoStartTimer(room);
  if (!room.autoStartNextHand || room.autoStartPaused) return;
  const readyCount = room.seats.filter(p => p && p.chips > 0).length;
  if (readyCount < 2) return;

  room.nextHandAt = Date.now() + room.autoStartDelayMs;
  addLog(room, `⏱️ ${Math.round(room.autoStartDelayMs / 1000)}초 후 다음 핸드가 자동 시작됩니다.`);
  room.autoStartTimer = setTimeout(() => {
    room.autoStartTimer = null;
    room.nextHandAt = 0;
    if ((room.stage === 'SHOWDOWN' || room.stage === 'WAITING') && room.autoStartNextHand && !room.autoStartPaused) {
      startHand(room);
    }
  }, room.autoStartDelayMs);
}

function addLog(room, msg) {
  room.logs.unshift(msg);
  if (room.logs.length > 50) room.logs.pop();
}

function calculateRake(room, potAmount, sawFlop) {
  if (potAmount <= 0) return { distributablePot: 0, rakeAmount: 0 };
  if (room.noFlopNoDrop && !sawFlop) {
    addLog(room, `🛡️ No Flop No Drop (프리플랍 종료 레이크 면제)`);
    return { distributablePot: potAmount, rakeAmount: 0 };
  }
  const pct = Math.max(0, Number(room.rakePercent) || 0);
  const cap = Math.max(0, Number(room.rakeCap) || 0);
  const rawRake = Math.floor(potAmount * (pct / 100));
  const rakeAmount = cap > 0 ? Math.min(cap, rawRake) : rawRake;
  const distributablePot = Math.max(0, potAmount - rakeAmount);
  room.totalRakeCollected += rakeAmount;
  if (rakeAmount > 0) addLog(room, `🏦 레이크 ${rakeAmount.toLocaleString()} 차감 완료`);
  return { distributablePot, rakeAmount };
}

function getNextOccupiedSeat(room, fromSeat, filterFn) {
  for (let offset = 1; offset <= 10; offset++) {
    const idx = (fromSeat + offset) % 10;
    const p = room.seats[idx];
    if (p && (!filterFn || filterFn(p, idx))) return idx;
  }
  return -1;
}

function startHand(room) {
  clearAutoStartTimer(room);
  room.autoStartPaused = false;
  const readySeats = [];
  for (let i = 0; i < 10; i++) {
    if (room.seats[i] && room.seats[i].chips > 0) readySeats.push(i);
  }
  if (readySeats.length < 2) {
    addLog(room, '⚠️ 최소 2명 이상 착석(칩 보유)해야 게임을 시작할 수 있습니다.');
    broadcastRoom(room);
    return;
  }

  room.handCount += 1;
  room.deck = createDeck();
  room.communityCards = [];
  room.pot = 0;
  room.stage = 'PREFLOP';
  room.currentBet = room.bb;
  room.minRaise = room.bb;

  for (let i = 0; i < 10; i++) {
    const p = room.seats[i];
    if (p && p.chips > 0) {
      p.inHand = true;
      p.folded = false;
      p.allIn = false;
      p.bet = 0;
      p.totalContribution = 0;
      p.acted = false;
      p.hand = [room.deck.pop(), room.deck.pop()];
      p.handRank = '';
    } else if (p) {
      p.inHand = false;
      p.hand = [];
      p.handRank = '';
    }
  }

  room.dealerSeat = getNextOccupiedSeat(room, room.dealerSeat, p => p.inHand);
  let sbSeat, bbSeat;
  if (readySeats.length === 2) {
    sbSeat = room.dealerSeat;
    bbSeat = getNextOccupiedSeat(room, sbSeat, p => p.inHand);
  } else {
    sbSeat = getNextOccupiedSeat(room, room.dealerSeat, p => p.inHand);
    bbSeat = getNextOccupiedSeat(room, sbSeat, p => p.inHand);
  }

  if (room.ante > 0) postAnte(room, bbSeat, room.ante);
  postBlind(room, sbSeat, room.sb, 'SB');
  postBlind(room, bbSeat, room.bb, 'BB');

  room.turnSeat = getNextOccupiedSeat(room, bbSeat, p => p.inHand && !p.allIn);
  addLog(room, `🃏 핸드 #${room.handCount} 시작 (딜러: ${room.seats[room.dealerSeat].name} · ${room.sb.toLocaleString()}/${room.bb.toLocaleString()} Ante ${room.ante.toLocaleString()})`);
  broadcastRoom(room);
}

function postAnte(room, seatIdx, amount) {
  const p = room.seats[seatIdx];
  const actual = Math.min(p.chips, amount);
  if (actual <= 0) return;
  p.chips -= actual;
  p.totalContribution += actual;
  room.pot += actual;
  if (p.chips === 0) p.allIn = true;
  addLog(room, `${p.name} [BB Ante] ${actual.toLocaleString()} 지불`);
}

function postBlind(room, seatIdx, amount, label) {
  const p = room.seats[seatIdx];
  const actual = Math.min(p.chips, amount);
  p.chips -= actual;
  p.bet += actual;
  p.totalContribution += actual;
  room.pot += actual;
  if (p.chips === 0) p.allIn = true;
  addLog(room, `${p.name} [${label}] ${actual.toLocaleString()} 지불`);
}

function advanceStageOrTurn(room) {
  const alive = [];
  for (let i = 0; i < 10; i++) {
    if (room.seats[i] && room.seats[i].inHand && !room.seats[i].folded) alive.push(i);
  }

  if (alive.length === 1) {
    const winner = room.seats[alive[0]];
    const sawFlop = room.communityCards.length >= 3;
    const { distributablePot } = calculateRake(room, room.pot, sawFlop);
    winner.chips += distributablePot;
    addLog(room, `🏆 ${winner.name} 단독 승리! (+${distributablePot.toLocaleString()})`);
    room.pot = 0;
    room.stage = 'SHOWDOWN';
    room.turnSeat = -1;
    scheduleAutoStart(room);
    broadcastRoom(room);
    return;
  }

  const canAct = alive.filter(idx => !room.seats[idx].allIn);
  const allMatched = canAct.every(idx => room.seats[idx].acted && room.seats[idx].bet === room.currentBet);

  if (canAct.length <= 1 && allMatched) {
    while (room.communityCards.length < 5) room.communityCards.push(room.deck.pop());
    resolveShowdown(room);
    return;
  }

  if (allMatched) {
    for (const idx of alive) {
      room.seats[idx].bet = 0;
      room.seats[idx].acted = false;
    }
    room.currentBet = 0;
    room.minRaise = room.bb;

    if (room.stage === 'PREFLOP') {
      room.stage = 'FLOP';
      room.communityCards.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
      addLog(room, '--- FLOP 오픈 ---');
    } else if (room.stage === 'FLOP') {
      room.stage = 'TURN';
      room.communityCards.push(room.deck.pop());
      addLog(room, '--- TURN 오픈 ---');
    } else if (room.stage === 'TURN') {
      room.stage = 'RIVER';
      room.communityCards.push(room.deck.pop());
      addLog(room, '--- RIVER 오픈 ---');
    } else if (room.stage === 'RIVER') {
      resolveShowdown(room);
      return;
    }

    room.turnSeat = getNextOccupiedSeat(room, room.dealerSeat, p => p.inHand && !p.folded && !p.allIn);
    broadcastRoom(room);
    return;
  }

  room.turnSeat = getNextOccupiedSeat(room, room.turnSeat, p => p.inHand && !p.folded && !p.allIn);
  broadcastRoom(room);
}

function resolveShowdown(room) {
  room.stage = 'SHOWDOWN';
  room.turnSeat = -1;

  const contenders = [];
  for (let i = 0; i < 10; i++) {
    const p = room.seats[i];
    if (p && p.inHand && !p.folded) {
      const evalRes = evaluate7([...p.hand, ...room.communityCards]);
      p.handRank = evalRes.name;
      contenders.push({ seat: i, player: p, score: evalRes.score, rankName: evalRes.name });
    }
  }

  const sawFlop = room.communityCards.length >= 3;
  const { distributablePot } = calculateRake(room, room.pot, sawFlop);
  let remainingPot = distributablePot;
  const contributors = room.seats.filter(p => p && p.totalContribution > 0);
  const totalContribSum = contributors.reduce((sum, p) => sum + p.totalContribution, 0);

  while (remainingPot > 0 && contenders.length > 0) {
    const activeContenders = contenders.filter(c => c.player.totalContribution > 0);
    if (activeContenders.length === 0) break;

    const minContrib = Math.min(...activeContenders.map(c => c.player.totalContribution));
    let rawSlice = 0;
    for (const p of contributors) {
      const take = Math.min(p.totalContribution, minContrib);
      p.totalContribution -= take;
      rawSlice += take;
    }

    const sidePot = totalContribSum > 0
      ? Math.min(remainingPot, Math.floor(distributablePot * (rawSlice / totalContribSum)))
      : remainingPot;

    remainingPot = Math.max(0, remainingPot - sidePot);

    const bestScore = Math.max(...activeContenders.map(c => c.score));
    const winners = activeContenders.filter(c => c.score === bestScore);
    const share = Math.floor(sidePot / winners.length);
    const remainder = sidePot % winners.length;

    winners.forEach((w, idx) => {
      const winAmt = share + (idx === 0 ? remainder : 0);
      w.player.chips += winAmt;
      addLog(room, `🎉 쇼다운 승자: ${w.player.name} (${w.rankName}) +${winAmt.toLocaleString()}`);
    });
  }

  if (remainingPot > 0 && contenders.length > 0) {
    const bestScore = Math.max(...contenders.map(c => c.score));
    const winners = contenders.filter(c => c.score === bestScore);
    winners[0].player.chips += remainingPot;
    addLog(room, `➕ 잔여 팟 ${remainingPot.toLocaleString()} → ${winners[0].player.name}`);
  }

  room.pot = 0;
  scheduleAutoStart(room);
  broadcastRoom(room);
}

function broadcastRoom(room) {
  const allSockets = [...Object.keys(room.spectators), ...room.seats.filter(Boolean).map(p => p.id)];
  const uniqueSockets = [...new Set(allSockets)];

  uniqueSockets.forEach(sockId => {
    const isHost = room.hostId === sockId;
    const sanitizedSeats = room.seats.map(p => {
      if (!p) return null;
      const showCards = (p.id === sockId) || (room.stage === 'SHOWDOWN' && p.inHand && !p.folded);
      return {
        id: p.id,
        name: p.name,
        chips: p.chips,
        bet: p.bet,
        inHand: p.inHand,
        folded: p.folded,
        allIn: p.allIn,
        handRank: p.handRank,
        hand: showCards ? p.hand : (p.inHand && !p.folded ? [{ hidden: true }, { hidden: true }] : [])
      };
    });

    io.to(sockId).emit('roomState', {
      id: room.id,
      hostId: room.hostId,
      myId: sockId,
      isHost,
      startingChips: room.startingChips,
      sb: room.sb,
      bb: room.bb,
      ante: room.ante,
      rakePercent: room.rakePercent,
      rakeCap: room.rakeCap,
      noFlopNoDrop: room.noFlopNoDrop,
      autoStartNextHand: room.autoStartNextHand,
      autoStartPaused: room.autoStartPaused,
      nextHandAt: room.nextHandAt,
      totalRakeCollected: isHost ? room.totalRakeCollected : 0,
      handCount: room.handCount,
      seats: sanitizedSeats,
      spectatorCount: Object.keys(room.spectators).length,
      spectators: Object.values(room.spectators),
      communityCards: room.communityCards,
      pot: room.pot,
      stage: room.stage,
      dealerSeat: room.dealerSeat,
      turnSeat: room.turnSeat,
      currentBet: room.currentBet,
      minRaise: room.minRaise,
      logs: room.logs
    });
  });
}

io.on('connection', (socket) => {
  let currentRoomId = null;

  socket.on('joinRoom', ({ roomId, name }) => {
    const cleanRoom = (roomId || 'friends').trim();
    const cleanName = (name || '플레이어').trim().slice(0, 12);
    currentRoomId = cleanRoom;

    const room = getOrCreateRoom(cleanRoom);
    socket.join(cleanRoom);

    if (!room.hostId) {
      room.hostId = socket.id;
      addLog(room, `👑 ${cleanName}님이 방장으로 입장했습니다.`);
    } else {
      addLog(room, `👋 ${cleanName}님이 입장했습니다 (관전 대기중).`);
    }

    room.spectators[socket.id] = { id: socket.id, name: cleanName };
    broadcastRoom(room);
  });

  socket.on('sitDown', (seatIdx) => {
    const room = rooms[currentRoomId];
    if (!room || seatIdx < 0 || seatIdx > 9) return;
    if (room.seats[seatIdx]) return;

    const alreadySeated = room.seats.findIndex(p => p && p.id === socket.id);
    if (alreadySeated !== -1) return;

    const spec = room.spectators[socket.id];
    const name = spec ? spec.name : '플레이어';
    delete room.spectators[socket.id];

    room.seats[seatIdx] = {
      id: socket.id,
      name,
      chips: room.startingChips,
      bet: 0,
      totalContribution: 0,
      inHand: false,
      folded: false,
      allIn: false,
      acted: false,
      hand: [],
      handRank: ''
    };
    addLog(room, `🪑 ${name}님이 ${seatIdx + 1}번 좌석에 앉았습니다. (${room.startingChips.toLocaleString()})`);
    broadcastRoom(room);
  });

  socket.on('standUp', () => {
    const room = rooms[currentRoomId];
    if (!room) return;
    const seatIdx = room.seats.findIndex(p => p && p.id === socket.id);
    if (seatIdx === -1) return;

    const p = room.seats[seatIdx];
    room.spectators[socket.id] = { id: socket.id, name: p.name };
    room.seats[seatIdx] = null;
    addLog(room, `🚶 ${p.name}님이 자리에서 일어나 관전 모드로 전환했습니다.`);

    if (room.stage !== 'WAITING' && room.stage !== 'SHOWDOWN' && p.inHand && !p.folded) {
      advanceStageOrTurn(room);
    } else {
      broadcastRoom(room);
    }
  });

  socket.on('action', ({ type, amount }) => {
    const room = rooms[currentRoomId];
    if (!room || room.turnSeat === -1) return;
    const p = room.seats[room.turnSeat];
    if (!p || p.id !== socket.id) return;

    if (type === 'FOLD') {
      p.folded = true;
      p.acted = true;
      addLog(room, `${p.name}: 폴드 (Fold)`);
    } else if (type === 'CALL') {
      const toCall = room.currentBet - p.bet;
      const actual = Math.min(p.chips, toCall);
      p.chips -= actual;
      p.bet += actual;
      p.totalContribution += actual;
      room.pot += actual;
      p.acted = true;
      if (p.chips === 0) p.allIn = true;
      addLog(room, actual === 0 ? `${p.name}: 체크 (Check)` : `${p.name}: 콜 (${actual.toLocaleString()})`);
    } else if (type === 'RAISE') {
      const targetBet = Math.max(room.currentBet + room.minRaise, Number(amount) || 0);
      const needed = targetBet - p.bet;
      const actual = Math.min(p.chips, needed);
      const finalBet = p.bet + actual;
      const raiseDiff = finalBet - room.currentBet;

      if (raiseDiff > 0) {
        room.minRaise = Math.max(room.minRaise, raiseDiff);
        room.currentBet = finalBet;
        room.seats.forEach((other, idx) => {
          if (other && idx !== room.turnSeat && other.inHand && !other.folded && !other.allIn) {
            other.acted = false;
          }
        });
      }

      p.chips -= actual;
      p.bet = finalBet;
      p.totalContribution += actual;
      room.pot += actual;
      p.acted = true;
      if (p.chips === 0) p.allIn = true;
      addLog(room, p.allIn ? `${p.name}: 올인! (${finalBet.toLocaleString()})` : `${p.name}: 레이즈 → ${finalBet.toLocaleString()}`);
    }

    advanceStageOrTurn(room);
  });

  socket.on('hostStartHand', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;
    room.autoStartNextHand = true;
    startHand(room);
  });

  socket.on('hostPauseAutoStart', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;
    room.autoStartPaused = !room.autoStartPaused;
    if (room.autoStartPaused) {
      clearAutoStartTimer(room);
      addLog(room, `⏸️ 방장이 자동 핸드 시작을 일시정지했습니다.`);
    } else {
      addLog(room, `▶️ 방장이 자동 핸드 시작을 재개했습니다.`);
      if (room.stage === 'SHOWDOWN' || room.stage === 'WAITING') scheduleAutoStart(room);
    }
    broadcastRoom(room);
  });

  socket.on('hostStopTable', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;
    room.autoStartNextHand = false;
    room.autoStartPaused = false;
    clearAutoStartTimer(room);
    addLog(room, `⏹️ 방장이 자동 핸드 시작을 정지했습니다.`);
    broadcastRoom(room);
  });

  socket.on('hostUpdateSettings', ({ sb, bb, ante, startingChips, rakePercent, rakeCap, noFlopNoDrop, autoStartNextHand }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;

    if (sb !== undefined && Number(sb) > 0) room.sb = Number(sb);
    if (bb !== undefined && Number(bb) > 0) room.bb = Number(bb);
    if (ante !== undefined) room.ante = Math.max(0, Number(ante) || 0);
    if (startingChips !== undefined && Number(startingChips) > 0) room.startingChips = Number(startingChips);
    if (rakePercent !== undefined) room.rakePercent = Math.max(0, Math.min(50, Number(rakePercent) || 0));
    if (rakeCap !== undefined) room.rakeCap = Math.max(0, Number(rakeCap) || 0);
    if (noFlopNoDrop !== undefined) room.noFlopNoDrop = Boolean(noFlopNoDrop);
    if (autoStartNextHand !== undefined) {
      room.autoStartNextHand = Boolean(autoStartNextHand);
      if (!room.autoStartNextHand) {
        room.autoStartPaused = false;
        clearAutoStartTimer(room);
      } else if (room.stage === 'SHOWDOWN' || room.stage === 'WAITING') {
        scheduleAutoStart(room);
      }
    }

    addLog(room, `⚙️ 설정 변경: ${room.sb.toLocaleString()}/${room.bb.toLocaleString()} Ante ${room.ante.toLocaleString()}, 레이크 ${room.rakePercent}% (Cap ${room.rakeCap.toLocaleString()}), 자동시작 ${room.autoStartNextHand ? 'ON' : 'OFF'}`);
    broadcastRoom(room);
  });

  socket.on('hostResetRakeStats', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;
    room.totalRakeCollected = 0;
    room.handCount = 0;
    addLog(room, `🔄 누적 레이크 및 핸드 카운트가 초기화되었습니다.`);
    broadcastRoom(room);
  });

  socket.on('hostRebuy', ({ seatIdx, amount }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;
    const p = room.seats[seatIdx];
    if (!p) return;
    const addAmt = Number(amount) || room.startingChips;
    p.chips += addAmt;
    addLog(room, `💰 방장이 ${p.name}에게 ${addAmt.toLocaleString()} 리바이 지급`);
    broadcastRoom(room);
  });

  socket.on('hostKick', (seatIdx) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostId !== socket.id) return;
    const p = room.seats[seatIdx];
    if (!p) return;
    room.spectators[p.id] = { id: p.id, name: p.name };
    room.seats[seatIdx] = null;
    addLog(room, `🚫 방장이 ${p.name}님을 자리에서 비웠습니다.`);
    broadcastRoom(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[currentRoomId];
    if (!room) return;

    delete room.spectators[socket.id];
    const seatIdx = room.seats.findIndex(p => p && p.id === socket.id);
    if (seatIdx !== -1) {
      const p = room.seats[seatIdx];
      addLog(room, `🔌 ${p.name}님 연결 끊김`);
      room.seats[seatIdx] = null;
    }

    if (room.hostId === socket.id) {
      const nextSeated = room.seats.find(Boolean);
      const nextSpec = Object.values(room.spectators)[0];
      room.hostId = nextSeated ? nextSeated.id : (nextSpec ? nextSpec.id : null);
      if (room.hostId) {
        const newHostName = nextSeated ? nextSeated.name : nextSpec.name;
        addLog(room, `👑 방장이 ${newHostName}님에게 위임되었습니다.`);
      }
    }

    if (room.stage !== 'WAITING' && room.stage !== 'SHOWDOWN') {
      advanceStageOrTurn(room);
    } else {
      broadcastRoom(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Holdem server running on http://localhost:${PORT}`);
});
