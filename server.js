const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const HOST_KEY = process.env.HOST_KEY || 'admin2026';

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
      hostSocketId: null,
      startingChips: 500000,
      sb: 2000,
      bb: 5000,
      ante: 1000,
      rakePercent: 5,
      rakeCap: 35000,
      noFlopNoDrop: true,
      autoStartNextHand: true,
      autoStartPaused: false,
      showdownDelayMs: 4000,
      autoStartTimer: null,
      nextHandAt: 0,
      turnDurationMs: 15000,
      turnTimer: null,
      turnDeadline: 0,
      revealedCommunityCount: 0,
      allFoldWin: false,
      rabbitCards: [],
      rabbitHuntedCount: 0,
      totalRakeCollected: 0,
      handCount: 0,
      seats: Array(10).fill(null),
      players: {},          // socketId -> { id, name }
      pendingRequests: [],  // [{ socketId, name, seatIdx, chips, requestedAt }]
      chatMessages: [],     // 핸디/방장 전용 대화 채팅 (진행 상황 업데이트 없음)
      handLogs: [],         // 핸드 진행/베팅/쇼다운 로그
      potBreakdown: [],     // 메인팟/사이드팟 분배 내역
      deck: [],
      communityCards: [],
      pot: 0,
      stage: 'WAITING',
      dealerSeat: -1,
      turnSeat: -1,
      currentBet: 0,
      minRaise: 5000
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

function clearTurnTimer(room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  room.turnDeadline = 0;
}

function startTurnTimer(room) {
  clearTurnTimer(room);
  if (room.turnSeat === -1 || room.stage === 'WAITING' || room.stage === 'SHOWDOWN') return;
  const activeSeat = room.turnSeat;
  const activePlayer = room.seats[activeSeat];
  if (!activePlayer) return;

  room.turnDeadline = Date.now() + room.turnDurationMs;
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    room.turnDeadline = 0;
    const current = room.seats[activeSeat];
    if (!current || current.id !== activePlayer.id || room.turnSeat !== activeSeat) return;

    const toCall = room.currentBet - current.bet;
    if (toCall === 0) {
      current.acted = true;
    } else {
      current.folded = true;
      current.acted = true;
    }
    advanceStageOrTurn(room);
  }, room.turnDurationMs);
}

function scheduleShowdownNextHand(room) {
  clearAutoStartTimer(room);
  if (!room.autoStartNextHand || room.autoStartPaused) return;
  clearTurnTimer(room);
  const readyCount = room.seats.filter(p => p && p.chips > 0 && !p.away).length;
  if (readyCount < 2) return;

  room.nextHandAt = Date.now() + room.showdownDelayMs;
  room.autoStartTimer = setTimeout(() => {
    room.autoStartTimer = null;
    room.nextHandAt = 0;
    if (room.stage === 'SHOWDOWN' && room.autoStartNextHand && !room.autoStartPaused) {
      startHand(room);
    }
  }, room.showdownDelayMs);
}

function calculateRake(room, potAmount, sawFlop) {
  if (potAmount <= 0) return { distributablePot: 0, rakeAmount: 0 };
  if (room.noFlopNoDrop && !sawFlop) {
    return { distributablePot: potAmount, rakeAmount: 0 };
  }
  const pct = Math.max(0, Number(room.rakePercent) || 0);
  const cap = Math.max(0, Number(room.rakeCap) || 0);
  const rawRake = Math.floor(potAmount * (pct / 100));
  const rakeAmount = cap > 0 ? Math.min(cap, rawRake) : rawRake;
  const distributablePot = Math.max(0, potAmount - rakeAmount);
  room.totalRakeCollected += rakeAmount;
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

function pushHandLog(room, text) {
  if (!room || !text) return;
  if (!Array.isArray(room.handLogs)) room.handLogs = [];
  room.handLogs.push({
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    text: String(text).slice(0, 180),
    time: new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
  });
  if (room.handLogs.length > 100) room.handLogs.shift();
}

function startHand(room) {
  clearAutoStartTimer(room);
  room.autoStartPaused = false;

  const readySeats = [];
  for (let i = 0; i < 10; i++) {
    if (room.seats[i] && room.seats[i].chips > 0 && !room.seats[i].away) readySeats.push(i);
  }
  if (readySeats.length < 2) {
    room.stage = 'WAITING';
    broadcastRoom(room);
    return;
  }

  room.handCount += 1;
  room.deck = createDeck();
  room.communityCards = [];
  room.pot = 0;
  room.stage = 'PREFLOP';
  room.revealedCommunityCount = 0;
  room.allFoldWin = false;
  room.rabbitCards = [];
  room.rabbitHuntedCount = 0;
  room.potBreakdown = [];
  room.currentBet = room.bb;
  room.minRaise = room.bb;

  for (let i = 0; i < 10; i++) {
    const p = room.seats[i];
    if (p && p.chips > 0 && !p.away) {
      p.inHand = true;
      p.folded = false;
      p.allIn = false;
      p.bet = 0;
      p.totalContribution = 0;
      p.acted = false;
      p.hand = [room.deck.pop(), room.deck.pop()];
      p.handRank = '';
      p.lastWin = 0;
      p.revealedIndices = [];
    } else if (p) {
      p.inHand = false;
      p.hand = [];
      p.handRank = '';
      p.lastWin = 0;
      p.revealedIndices = [];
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

  pushHandLog(room, `#${room.handCount} 핸드 시작 (D: ${room.dealerSeat + 1}번, SB ${room.sb.toLocaleString()}/BB ${room.bb.toLocaleString()})`);
  room.turnSeat = getNextOccupiedSeat(room, bbSeat, p => p.inHand && !p.allIn);
  startTurnTimer(room);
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
}

function postBlind(room, seatIdx, amount) {
  const p = room.seats[seatIdx];
  const actual = Math.min(p.chips, amount);
  p.chips -= actual;
  p.bet += actual;
  p.totalContribution += actual;
  room.pot += actual;
  if (p.chips === 0) p.allIn = true;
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
    winner.lastWin = distributablePot;
    winner.handRank = '';
    room.potBreakdown = [{
      label: '메인팟 (올폴드)',
      amount: distributablePot,
      winners: [{ seatIdx: alive[0], seatNumber: alive[0] + 1, name: winner.name, amount: distributablePot, handName: '' }]
    }];
    pushHandLog(room, `🏆 ${alive[0] + 1}번 ${winner.name} 올폴드 승리 (+${distributablePot.toLocaleString()})`);
    room.pot = 0;
    room.stage = 'SHOWDOWN';
    room.allFoldWin = true;
    room.turnSeat = -1;
    clearTurnTimer(room);
    room.revealedCommunityCount = room.communityCards.length;
    const needed = Math.max(0, 5 - room.communityCards.length);
    room.rabbitCards = needed > 0 ? room.deck.slice(-needed).reverse() : [];
    scheduleShowdownNextHand(room);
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
      room.revealedCommunityCount = 3;
    } else if (room.stage === 'FLOP') {
      room.stage = 'TURN';
      room.communityCards.push(room.deck.pop());
      room.revealedCommunityCount = 4;
    } else if (room.stage === 'TURN') {
      room.stage = 'RIVER';
      room.communityCards.push(room.deck.pop());
      room.revealedCommunityCount = 5;
    } else if (room.stage === 'RIVER') {
      resolveShowdown(room);
      return;
    }

    room.turnSeat = getNextOccupiedSeat(room, room.dealerSeat, p => p.inHand && !p.folded && !p.allIn);
    startTurnTimer(room);
    broadcastRoom(room);
    return;
  }

  room.turnSeat = getNextOccupiedSeat(room, room.turnSeat, p => p.inHand && !p.folded && !p.allIn);
  startTurnTimer(room);
  broadcastRoom(room);
}

function resolveShowdown(room) {
  room.stage = 'SHOWDOWN';
  room.allFoldWin = false;
  room.turnSeat = -1;
  clearTurnTimer(room);
  room.revealedCommunityCount = room.communityCards.length;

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

  const breakdown = [];
  let potIndex = 0;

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

    const potWinners = [];
    winners.forEach((w, idx) => {
      const winAmt = share + (idx === 0 ? remainder : 0);
      w.player.chips += winAmt;
      w.player.lastWin = (w.player.lastWin || 0) + winAmt;
      potWinners.push({
        seatIdx: w.seat,
        seatNumber: w.seat + 1,
        name: w.player.name,
        amount: winAmt,
        handName: w.rankName
      });
    });

    if (sidePot > 0) {
      breakdown.push({
        label: potIndex === 0 ? '메인팟' : `사이드팟 ${potIndex}`,
        amount: sidePot,
        winners: potWinners
      });
      potIndex += 1;
    }
  }

  if (remainingPot > 0 && contenders.length > 0) {
    const bestScore = Math.max(...contenders.map(c => c.score));
    const winners = contenders.filter(c => c.score === bestScore);
    winners[0].player.chips += remainingPot;
    winners[0].player.lastWin = (winners[0].player.lastWin || 0) + remainingPot;
    if (breakdown.length > 0) {
      breakdown[breakdown.length - 1].amount += remainingPot;
      breakdown[breakdown.length - 1].winners[0].amount += remainingPot;
    }
  }

  room.potBreakdown = breakdown;
  if (breakdown.length > 0) {
    const summary = breakdown.map(b =>
      `${b.label}(${b.amount.toLocaleString()}): ` +
      b.winners.map(w => `${w.seatNumber}번 ${w.name} ${w.handName}`).join(', ')
    ).join(' / ');
    pushHandLog(room, `🏆 쇼다운 · ${summary}`);
  }

  room.pot = 0;
  scheduleShowdownNextHand(room);
  broadcastRoom(room);
}

function getProjectedWinners(room) {
  if (!room || room.stage === 'WAITING' || room.stage === 'SHOWDOWN') return [];
  const aliveSeats = [];
  for (let i = 0; i < 10; i++) {
    const p = room.seats[i];
    if (p && p.inHand && !p.folded && Array.isArray(p.hand) && p.hand.length >= 2) {
      aliveSeats.push({ seat: i, player: p });
    }
  }
  if (aliveSeats.length === 0) return [];
  if (aliveSeats.length === 1) {
    return [{
      seatIdx: aliveSeats[0].seat,
      seatNumber: aliveSeats[0].seat + 1,
      name: aliveSeats[0].player.name,
      handName: '올폴드 확정'
    }];
  }

  const currentBoard = Array.isArray(room.communityCards) ? room.communityCards : [];
  const needed = Math.max(0, 5 - currentBoard.length);
  if (!Array.isArray(room.deck) || room.deck.length < needed) return [];
  const remainingBoard = needed > 0 ? room.deck.slice(-needed).reverse() : [];
  const fullBoard = [...currentBoard, ...remainingBoard];
  if (fullBoard.length < 5) return [];

  const evaluated = aliveSeats.map(({ seat, player }) => {
    const res = evaluate7([...player.hand, ...fullBoard]);
    return {
      seatIdx: seat,
      seatNumber: seat + 1,
      name: player.name,
      score: res.score,
      handName: res.name
    };
  });

  const bestScore = Math.max(...evaluated.map(e => e.score));
  return evaluated
    .filter(e => e.score === bestScore)
    .map(({ seatIdx, seatNumber, name, handName }) => ({
      seatIdx,
      seatNumber,
      name,
      handName
    }));
}

function getUpcomingBoard(room) {
  if (!room || room.stage === 'WAITING' || room.stage === 'SHOWDOWN') return [];
  const currentCount = Array.isArray(room.communityCards) ? room.communityCards.length : 0;
  const needed = Math.max(0, 5 - currentCount);
  if (needed === 0 || !Array.isArray(room.deck) || room.deck.length < needed) return [];
  const nextCards = room.deck.slice(-needed).reverse();
  const labels = ['F1', 'F2', 'F3', 'T', 'R'];
  return nextCards.map((c, idx) => ({
    rank: c.rank,
    suit: c.suit,
    val: c.val,
    slot: labels[currentCount + idx] || ''
  }));
}

function broadcastRoom(room) {
  const socketIds = new Set([
    ...Object.keys(room.players),
    ...(room.hostSocketId ? [room.hostSocketId] : [])
  ]);

  socketIds.forEach(sockId => {
    const isHost = room.hostSocketId === sockId;
    const sanitizedSeats = room.seats.map(p => {
      if (!p) return null;
      const canRevealAllFold = (room.stage === 'SHOWDOWN' && room.allFoldWin && p.inHand && !p.folded);
      const revIdx = canRevealAllFold && Array.isArray(p.revealedIndices) ? p.revealedIndices : [];
      const showAllCards = (p.id === sockId) || isHost || (room.stage === 'SHOWDOWN' && !room.allFoldWin && p.inHand && !p.folded);
      let handView = [];
      if (showAllCards) {
        handView = p.hand;
      } else if (canRevealAllFold && Array.isArray(p.hand) && p.hand.length > 0) {
        handView = p.hand.map((c, idx) => (revIdx.includes(idx) ? { ...c, revealed: true } : { hidden: true }));
      } else if (p.inHand && !p.folded) {
        handView = [{ hidden: true }, { hidden: true }];
      }
      return {
        id: p.id,
        name: p.name,
        chips: p.chips,
        totalBuyIn: p.totalBuyIn || room.startingChips,
        bet: p.bet,
        inHand: p.inHand,
        folded: p.folded,
        allIn: p.allIn,
        away: Boolean(p.away),
        handRank: p.handRank,
        lastWin: p.lastWin || 0,
        revealedIndices: revIdx,
        hand: handView
      };
    });

    const myPendingSeats = room.pendingRequests
      .filter(r => r.socketId === sockId)
      .map(r => r.seatIdx);

    io.to(sockId).emit('roomState', {
      id: room.id,
      myId: sockId,
      role: isHost ? 'HOST' : 'HANDY',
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
      showdownDelayMs: room.showdownDelayMs,
      nextHandAt: room.nextHandAt,
      totalRakeCollected: isHost ? room.totalRakeCollected : 0,
      handCount: room.handCount,
      seats: sanitizedSeats,
      pendingRequests: isHost ? room.pendingRequests : [],
      myPendingSeats,
      chatMessages: room.chatMessages,
      handLogs: isHost ? (room.handLogs || []) : [],
      potBreakdown: room.potBreakdown || [],
      communityCards: room.communityCards,
      pot: room.pot,
      stage: room.stage,
      dealerSeat: room.dealerSeat,
      turnSeat: room.turnSeat,
      turnDeadline: room.turnDeadline,
      turnDurationMs: room.turnDurationMs,
      revealedCommunityCount: room.revealedCommunityCount,
      allFoldWin: Boolean(room.allFoldWin),
      canRabbitHunt: room.stage === 'SHOWDOWN' && Array.isArray(room.rabbitCards) && room.rabbitCards.length > 0 && room.communityCards.length < 5,
      rabbitHuntedCount: room.rabbitHuntedCount || 0,
      upcomingBoard: isHost ? getUpcomingBoard(room) : null,
      projectedWinners: isHost ? getProjectedWinners(room) : null,
      currentBet: room.currentBet,
      minRaise: room.minRaise
    });
  });
}

io.on('connection', (socket) => {
  let currentRoomId = null;

  socket.on('joinRoom', ({ roomId, name, role, hostKey }) => {
    const cleanRoom = (roomId || 'friends').trim();
    const cleanName = (name || '핸디').trim().slice(0, 12);
    currentRoomId = cleanRoom;
    const room = getOrCreateRoom(cleanRoom);
    socket.join(cleanRoom);

    if (role === 'HOST') {
      if (hostKey !== HOST_KEY) {
        socket.emit('authError', '방장 관리자 키가 올바르지 않습니다.');
        return;
      }
      room.hostSocketId = socket.id;
      socket.emit('authSuccess', { role: 'HOST' });
    } else {
      if (room.hostSocketId === socket.id) room.hostSocketId = null;
      room.players[socket.id] = { id: socket.id, name: cleanName };
      socket.emit('authSuccess', { role: 'HANDY' });
    }

    broadcastRoom(room);
  });

  // 핸디 착석 요청 → 방장 승인 대기
  socket.on('requestSeat', (seatIdx) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId === socket.id) return;
    if (seatIdx < 0 || seatIdx > 9 || room.seats[seatIdx]) return;

    const alreadySeated = room.seats.some(p => p && p.id === socket.id);
    if (alreadySeated) return;

    const player = room.players[socket.id];
    if (!player) return;

    const exists = room.pendingRequests.some(r => r.socketId === socket.id && r.seatIdx === seatIdx);
    if (!exists) {
      room.pendingRequests.push({
        socketId: socket.id,
        name: player.name,
        seatIdx,
        chips: room.startingChips,
        requestedAt: Date.now()
      });
    }
    broadcastRoom(room);
  });

  // 방장 착석 승인 (스택 조정 가능)
  socket.on('hostApproveSeat', ({ socketId, seatIdx, chips }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    const idx = Number(seatIdx);
    if (idx < 0 || idx > 9 || room.seats[idx]) return;

    const reqIndex = room.pendingRequests.findIndex(r => r.socketId === socketId && r.seatIdx === idx);
    const req = reqIndex !== -1 ? room.pendingRequests[reqIndex] : null;
    const player = room.players[socketId];
    if (!player) {
      if (reqIndex !== -1) room.pendingRequests.splice(reqIndex, 1);
      broadcastRoom(room);
      return;
    }

    room.pendingRequests = room.pendingRequests.filter(r => r.socketId !== socketId);
    const assignChips = Math.max(0, Number(chips) || (req ? req.chips : room.startingChips));

    room.seats[idx] = {
      id: socketId,
      name: player.name,
      chips: assignChips,
      totalBuyIn: assignChips,
      bet: 0,
      totalContribution: 0,
      inHand: false,
      folded: false,
      allIn: false,
      away: false,
      acted: false,
      hand: [],
      handRank: '',
      lastWin: 0
    };
    broadcastRoom(room);
  });

  // 방장 착석 거절
  socket.on('hostRejectSeat', ({ socketId, seatIdx }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    room.pendingRequests = room.pendingRequests.filter(
      r => !(r.socketId === socketId && (seatIdx === undefined || r.seatIdx === Number(seatIdx)))
    );
    broadcastRoom(room);
  });

  // 핸디/방장 채팅
  socket.on('sendChat', (text) => {
    const room = rooms[currentRoomId];
    if (!room) return;
    const cleanText = String(text || '').trim().slice(0, 160);
    if (!cleanText) return;

    const isHost = room.hostSocketId === socket.id;
    const sender = isHost
      ? '👑 방장'
      : (room.players[socket.id]?.name || '핸디');

    room.chatMessages.push({
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      sender,
      isHost,
      text: cleanText,
      time: new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
    });
    if (room.chatMessages.length > 80) room.chatMessages.shift();
    broadcastRoom(room);
  });

  socket.on('standUp', () => {
    const room = rooms[currentRoomId];
    if (!room) return;
    const seatIdx = room.seats.findIndex(p => p && p.id === socket.id);
    if (seatIdx === -1) return;

    const p = room.seats[seatIdx];
    p.away = !p.away;

    if (p.away && room.stage !== 'WAITING' && room.stage !== 'SHOWDOWN' && p.inHand && !p.folded) {
      p.folded = true;
      p.acted = true;
      p.bet = 0;
      if (room.turnSeat === seatIdx) {
        clearTurnTimer(room);
        advanceStageOrTurn(room);
        return;
      }
    }
    broadcastRoom(room);
  });

  socket.on('action', ({ type, amount }) => {
    const room = rooms[currentRoomId];
    if (!room || room.turnSeat === -1) return;
    const p = room.seats[room.turnSeat];
    if (!p || p.id !== socket.id) return;
    clearTurnTimer(room);

    if (type === 'FOLD') {
      p.folded = true;
      p.acted = true;
      pushHandLog(room, `${room.turnSeat + 1}번 ${p.name} 폴드`);
    } else if (type === 'CALL') {
      const toCall = room.currentBet - p.bet;
      const actual = Math.min(p.chips, toCall);
      p.chips -= actual;
      p.bet += actual;
      p.totalContribution += actual;
      room.pot += actual;
      p.acted = true;
      if (p.chips === 0) p.allIn = true;
      pushHandLog(room, `${room.turnSeat + 1}번 ${p.name} ${toCall === 0 ? '체크' : '콜 ' + actual.toLocaleString()}${p.allIn ? ' (ALL-IN)' : ''}`);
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
      pushHandLog(room, `${room.turnSeat + 1}번 ${p.name} 레이즈 → ${finalBet.toLocaleString()}${p.allIn ? ' (ALL-IN)' : ''}`);
    }

    advanceStageOrTurn(room);
  });

  // --- 방장 컨트롤 ---
  socket.on('hostStartHand', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    room.autoStartNextHand = true;
    startHand(room);
  });

  socket.on('hostPauseAutoStart', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    room.autoStartPaused = !room.autoStartPaused;
    if (room.autoStartPaused) {
      clearAutoStartTimer(room);
    } else if (room.stage === 'SHOWDOWN') {
      scheduleShowdownNextHand(room);
    }
    broadcastRoom(room);
  });

  socket.on('hostStopTable', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    room.autoStartNextHand = false;
    room.autoStartPaused = false;
    clearAutoStartTimer(room);
    broadcastRoom(room);
  });

  socket.on('hostUpdateSettings', ({ sb, bb, ante, startingChips, rakePercent, rakeCap, noFlopNoDrop, autoStartNextHand }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;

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
      } else if (room.stage === 'SHOWDOWN') {
        scheduleShowdownNextHand(room);
      }
    }
    broadcastRoom(room);
  });

  socket.on('hostSetSeatChips', ({ seatIdx, chips }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    const p = room.seats[seatIdx];
    if (!p) return;
    p.chips = Math.max(0, Number(chips) || 0);
    broadcastRoom(room);
  });

  socket.on('hostRebuy', ({ seatIdx, amount }) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    const p = room.seats[seatIdx];
    if (!p) return;
    const addAmt = Number(amount) || room.startingChips;
    p.chips += addAmt;
    p.totalBuyIn = (p.totalBuyIn || room.startingChips) + addAmt;
    broadcastRoom(room);
  });

  socket.on('hostKick', (seatIdx) => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    if (!room.seats[seatIdx]) return;
    room.seats[seatIdx] = null;
    broadcastRoom(room);
  });

  socket.on('hostResetRakeStats', () => {
    const room = rooms[currentRoomId];
    if (!room || room.hostSocketId !== socket.id) return;
    room.totalRakeCollected = 0;
    room.handCount = 0;
    broadcastRoom(room);
  });

  socket.on('toggleRevealCard', (cardIdx) => {
    if (!currentRoomId) return;
    const room = rooms[currentRoomId];
    if (!room) return;
    if (!(room.stage === 'SHOWDOWN' && room.allFoldWin)) return;
    const seatIdx = room.seats.findIndex(p => p && p.id === socket.id);
    if (seatIdx === -1) return;
    const p = room.seats[seatIdx];
    if (!Array.isArray(p.hand) || p.hand.length === 0 || p.folded || !p.inHand) return;

    if (!Array.isArray(p.revealedIndices)) p.revealedIndices = [];
    if (cardIdx === 'ALL') {
      const allOpen = p.hand.every((_, i) => p.revealedIndices.includes(i));
      p.revealedIndices = allOpen ? [] : p.hand.map((_, i) => i);
    } else {
      const idx = Number(cardIdx);
      if (idx < 0 || idx >= p.hand.length) return;
      if (p.revealedIndices.includes(idx)) {
        p.revealedIndices = p.revealedIndices.filter(i => i !== idx);
      } else {
        p.revealedIndices = [...p.revealedIndices, idx].sort();
      }
    }
    broadcastRoom(room);
  });

  socket.on('rabbitHunt', () => {
    if (!currentRoomId) return;
    const room = rooms[currentRoomId];
    if (!room) return;
    if (room.stage !== 'SHOWDOWN') return;
    if (!Array.isArray(room.rabbitCards) || room.rabbitCards.length === 0) return;
    if (room.communityCards.length >= 5) return;

    const added = room.rabbitCards.map(c => ({ ...c, isRabbit: true }));
    room.communityCards = [...room.communityCards, ...added];
    room.rabbitHuntedCount = added.length;
    room.rabbitCards = [];
    broadcastRoom(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[currentRoomId];
    if (!room) return;

    delete room.players[socket.id];
    room.pendingRequests = room.pendingRequests.filter(r => r.socketId !== socket.id);

    const seatIdx = room.seats.findIndex(p => p && p.id === socket.id);
    if (seatIdx !== -1) {
      room.seats[seatIdx] = null;
    }

    if (room.hostSocketId === socket.id) {
      room.hostSocketId = null;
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
