const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// --- 카드 및 족보 판정 유틸리티 ---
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

// --- 방(Room) 상태 관리 ---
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
  if (potAmount <= 0) {
    return { distributablePot: 0, rakeAmount: 0 };
  }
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

  if (rakeAmount > 0) {
    addLog(room, `🏦 레이크 ${rakeAmount.toLocaleString()} 차감 완료`);
  }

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
    if (room.seats[i] && room.seats[i].chips > 0) {
      readySeats.push(i);
    }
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

  if (room.ante > 0) {
    postAnte(room, bbSeat, room.ante);
  }

  postBlind(room, sbSeat, room.sb, 'SB');
  postBlind(room, bbSeat, room.bb, 'BB');

  room.turnSeat = getNextOccupiedSeat(room, bbSeat, p => p.inHand && !p.allIn);
  addLog(
    room,
    `🃏 핸드 #${room.handCount} 시작 (딜러: ${room.seats[room.dealerSeat].name} · ${room.sb.toLocaleString()}/${room.bb.toLocaleString()} Ante ${room.ante.toLocaleString()})`
  );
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
    while (room.communityCards.length < 5) {
      room.communityCards.push(room.deck.pop());
    }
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
      p.handRank
