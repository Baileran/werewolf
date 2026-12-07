// 线下狼人杀 · 线上发牌器
// 核心状态机，纯逻辑，不依赖任何运行时 API。
//
// 设计原则：
//   - 主持人是唯一的控制端，游戏流程（天黑、发言、出局）在线下进行，程序只负责线上那几步。
//   - 玩家的身份牌只有自己能看到，直到主持人宣布游戏结束。
//   - 卡牌数量 == 座位数量，保证一人一张，不多不少。

export const MIN_CARDS = 2;
export const MAX_CARDS = 20;

export const PRESETS = [
  { name: '6 人局',  cards: ['狼人', '狼人', '预言家', '女巫', '平民', '平民'] },
  { name: '9 人局',  cards: ['狼人', '狼人', '狼人', '预言家', '女巫', '猎人', '平民', '平民', '平民'] },
  { name: '12 人局', cards: ['狼人', '狼人', '狼人', '狼人', '预言家', '女巫', '猎人', '白痴', '平民', '平民', '平民', '平民'] },
];

let uid = 0;
const nextId = (prefix) => prefix + (++uid).toString(36) + Math.random().toString(36).slice(2, 5);
const newToken = () => {
  let s = '';
  for (let i = 0; i < 20; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
};
const cleanName = (n, fallback = '玩家') => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 8) || fallback;

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export class Room {
  constructor(code) {
    this.code = code;
    this.hostToken = newToken();
    this.hostName = '主持人';
    this.cards = [];        // [{ id, name }]  数量 == 座位数
    this.seats = [];        // playerId | null
    this.players = new Map();
    this.phase = 'lobby';   // lobby | draw | play | vote | result | over
    this.votes = new Map(); // playerId -> seat | -1(弃票)
    this.voteResult = null;
    this.assign = new Map(); // playerId -> cardIndex（发牌时就定好，抽取只是翻开）
    this.log = [];
    this.seq = 0;
    this.createdAt = this.updatedAt = Date.now();
  }

  get capacity() { return this.cards.length; }

  touch() { this.updatedAt = Date.now(); }

  say(text) {
    this.log.push({ id: this.log.length + 1, text, at: Date.now() });
    if (this.log.length > 120) this.log.splice(0, this.log.length - 120);
  }

  // ---------- 座位与玩家 ----------

  playerAt(seat) {
    const pid = this.seats[seat - 1];
    return pid ? this.players.get(pid) : null;
  }

  seated() {
    return this.seats.map((pid) => (pid ? this.players.get(pid) : null)).filter(Boolean);
  }

  eligibleVoters() {
    return this.seated().filter((p) => p.hasCard && !p.out);
  }

  join(name, seat, token) {
    if (token) {
      for (const p of this.players.values()) {
        if (p.token === token) {
          p.connected = true;
          p.disconnectedAt = 0;
          this.touch();
          return p;
        }
      }
    }
    if (this.phase !== 'lobby') return { error: '这一局已经开始了，等下一局吧' };
    seat = Number(seat);
    if (!Number.isInteger(seat) || seat < 1 || seat > this.capacity) return { error: '序号无效' };
    if (this.seats[seat - 1]) return { error: '这个序号已经被占了' };
    const p = {
      id: nextId('p'),
      token: newToken(),
      name: cleanName(name),
      seat,
      connected: true,
      disconnectedAt: 0,
      hasCard: false,
      cardIndex: -1,
      out: false,
    };
    this.players.set(p.id, p);
    this.seats[seat - 1] = p.id;
    this.say(`${p.name} 进入 ${seat} 号位`);
    this.touch();
    return p;
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    if (this.phase !== 'lobby') {
      p.connected = false;
      p.disconnectedAt = Date.now();
      this.touch();
      return;
    }
    if (p.seat) this.seats[p.seat - 1] = null;
    this.players.delete(id);
    this.say(`${p.name} 离开了房间`);
    this.touch();
  }

  // ---------- 卡牌设置 ----------

  setCards(names) {
    if (this.phase !== 'lobby') return { error: '发牌后不能再改卡牌，等下一局' };
    if (!Array.isArray(names)) return { error: '卡牌格式不对' };
    const clean = names.map((n) => String(n || '').trim().slice(0, 6)).filter(Boolean);
    if (clean.length < MIN_CARDS) return { error: `至少要 ${MIN_CARDS} 张卡牌` };
    if (clean.length > MAX_CARDS) return { error: `最多 ${MAX_CARDS} 张卡牌` };
    if (clean.length < this.players.size) {
      return { error: `已经有 ${this.players.size} 人进房，卡牌不能少于这个数` };
    }
    if (clean.length < this.capacity) {
      for (let i = clean.length; i < this.capacity; i++) {
        if (this.seats[i]) return { error: '要减少的座位上海有人，先让他们离开' };
      }
    }
    const oldSeats = this.seats;
    this.cards = clean.map((name) => ({ id: nextId('c'), name }));
    this.seats = new Array(clean.length).fill(null);
    for (let i = 0; i < Math.min(oldSeats.length, clean.length); i++) this.seats[i] = oldSeats[i];
    this.say(`主持人设置了 ${clean.length} 张身份牌`);
    this.touch();
    return { ok: true };
  }

  // ---------- 发牌 ----------

  startDraw() {
    if (this.phase !== 'lobby') return { error: '现在不能发牌' };
    const seated = this.seated();
    if (seated.length === 0) return { error: '还没有玩家进房' };
    if (seated.length !== this.capacity) {
      return { error: `还差 ${this.capacity - seated.length} 人才能发牌` };
    }
    const indexes = shuffle(this.cards.map((_, i) => i));
    this.assign = new Map();
    seated.forEach((p, i) => {
      p.hasCard = false;
      p.cardIndex = indexes[i];
      this.assign.set(p.id, indexes[i]);
    });
    this.votes.clear();
    this.voteResult = null;
    this.phase = 'draw';
    this.seq++;
    this.say('主持人开始发牌，请各自抽取身份');
    this.touch();
    return { ok: true };
  }

  draw(playerId) {
    if (this.phase !== 'draw') return { error: '现在不能抽取' };
    const p = this.players.get(playerId);
    if (!p || !p.seat) return { error: '你不在这个房间里' };
    if (p.hasCard) return { error: '你已经抽过了' };
    const idx = this.assign.get(p.id);
    if (idx == null) return { error: '没有分到你的牌，请联系主持人' };
    p.hasCard = true;
    this.say(`${p.seat} 号已抽取身份`);
    if (this.seated().every((q) => q.hasCard)) {
      this.phase = 'play';
      this.seq++;
      this.say('所有人已拿到身份，游戏开始');
    }
    this.touch();
    return { ok: true };
  }

  /** 主持人代抽：给还没抽的人自动翻开，直接进入游戏 */
  forceDraw() {
    if (this.phase !== 'draw') return { error: '现在不能操作' };
    let n = 0;
    for (const p of this.seated()) {
      if (!p.hasCard) { p.hasCard = true; n++; }
    }
    this.phase = 'play';
    this.seq++;
    this.say(`主持人替 ${n} 人翻开了身份`);
    this.touch();
    return { ok: true, count: n };
  }

  // ---------- 投票 ----------

  startVote() {
    if (this.phase !== 'play') return { error: '现在不能开始投票' };
    const voters = this.eligibleVoters();
    if (voters.length < 2) return { error: '能投票的人太少' };
    this.votes.clear();
    this.voteResult = null;
    this.phase = 'vote';
    this.seq++;
    this.say('主持人发起投票');
    this.touch();
    return { ok: true };
  }

  vote(playerId, seat) {
    if (this.phase !== 'vote') return { error: '现在不是投票时间' };
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在这个房间里' };
    if (p.out) return { error: '你已经出局了，不能投票' };
    if (!p.hasCard) return { error: '你还没有身份牌' };
    if (this.votes.has(p.id)) return { error: '只能投一次票' };

    if (seat == null || seat === '') {
      this.votes.set(p.id, -1);
    } else {
      seat = Number(seat);
      const t = this.playerAt(seat);
      if (!t) return { error: '这个序号没有人' };
      if (t.out) return { error: '他已经出局了' };
      if (t.id === p.id) return { error: '不能投自己' };
      this.votes.set(p.id, seat);
    }
    if (this.eligibleVoters().every((q) => this.votes.has(q.id))) this.tally();
    this.touch();
    return { ok: true };
  }

  endVote() {
    if (this.phase !== 'vote') return { error: '现在不是投票时间' };
    this.tally();
    return { ok: true };
  }

  tally() {
    const counts = new Map();
    const detail = [];
    let abstain = 0;
    for (const [pid, seat] of this.votes) {
      const p = this.players.get(pid);
      if (!p) continue;
      if (seat === -1) { abstain++; detail.push({ from: p.seat, name: p.name, to: null }); continue; }
      counts.set(seat, (counts.get(seat) || 0) + 1);
      detail.push({ from: p.seat, name: p.name, to: seat });
    }
    const rows = [...counts.entries()]
      .map(([seat, count]) => ({ seat, count, name: (this.playerAt(seat) || {}).name || '' }))
      .sort((a, b) => b.count - a.count || a.seat - b.seat);
    this.voteResult = {
      rows,
      abstain,
      detail,
      tie: rows.length > 1 && rows[0].count === rows[1].count,
      voted: this.votes.size,
      total: this.eligibleVoters().length,
    };
    this.phase = 'result';
    this.seq++;
    this.say('投票结束，公布结果');
    this.touch();
  }

  closeResult() {
    if (this.phase !== 'result') return { error: '现在不能继续' };
    this.phase = 'play';
    this.seq++;
    this.touch();
    return { ok: true };
  }

  // ---------- 出局 / 结束 ----------

  setOut(seat, out) {
    if (!['play', 'vote', 'result'].includes(this.phase)) return { error: '现在不能标记出局' };
    const p = this.playerAt(seat);
    if (!p) return { error: '这个序号没有人' };
    if (p.out === !!out) return { ok: true };
    p.out = !!out;
    this.seq++;
    this.say(out ? `${p.seat} 号出局` : `${p.seat} 号恢复存活`);
    this.touch();
    return { ok: true };
  }

  endGame() {
    if (!['play', 'vote', 'result', 'draw'].includes(this.phase)) return { error: '现在不能结束游戏' };
    for (const p of this.seated()) if (!p.hasCard) p.hasCard = true;
    this.phase = 'over';
    this.seq++;
    this.say('游戏结束，公开所有身份');
    this.touch();
    return { ok: true };
  }

  reset() {
    if (this.phase !== 'over') return { error: '本局还没结束' };
    for (const p of this.players.values()) {
      p.hasCard = false;
      p.cardIndex = -1;
      p.out = false;
    }
    this.assign.clear();
    this.votes.clear();
    this.voteResult = null;
    this.phase = 'lobby';
    this.seq++;
    this.say('回到房间，准备下一局');
    this.touch();
    return { ok: true };
  }

  // ---------- 视图 ----------

  seatList() {
    return this.seats.map((pid, i) => {
      const p = pid ? this.players.get(pid) : null;
      return {
        seat: i + 1,
        name: p ? p.name : null,
        connected: p ? p.connected : false,
        hasCard: p ? p.hasCard : false,
        out: p ? p.out : false,
      };
    });
  }

  baseView() {
    const seatList = this.seatList();
    return {
      code: this.code,
      phase: this.phase,
      seq: this.seq,
      capacity: this.capacity,
      players: seatList,
      playerCount: seatList.filter((s) => s.name).length,
      drawnCount: seatList.filter((s) => s.hasCard).length,
      voteProgress: this.phase === 'vote'
        ? { voted: this.votes.size, total: this.eligibleVoters().length }
        : null,
      result: this.phase === 'result' || this.phase === 'play' ? this.voteResult : null,
      log: this.log.slice(-30),
      hostName: this.hostName,
    };
  }

  hostView() {
    const base = this.baseView();
    return {
      ...base,
      viewer: 'host',
      cards: this.cards.map((c, i) => ({ index: i + 1, name: c.name })),
      // 主持人本来就是发牌人，可以看到每个人的身份
      reveals: this.seats.map((pid, i) => {
        const p = pid ? this.players.get(pid) : null;
        const card = p && p.cardIndex >= 0 ? this.cards[p.cardIndex] : null;
        return { seat: i + 1, name: p ? p.name : null, card: card ? card.name : null, out: p ? p.out : false };
      }),
      you: { isHost: true, name: this.hostName },
    };
  }

  playerView(p) {
    const base = this.baseView();
    const card = p.cardIndex >= 0 && p.hasCard ? this.cards[p.cardIndex] : null;
    return {
      ...base,
      viewer: 'player',
      you: {
        isHost: false,
        id: p.id,
        seat: p.seat,
        name: p.name,
        hasCard: p.hasCard,
        card: card ? { name: card.name } : null,
        out: p.out,
        voted: this.votes.has(p.id),
        myVote: this.votes.has(p.id) ? this.votes.get(p.id) : null,
        canDraw: this.phase === 'draw' && !p.hasCard,
        canVote: this.phase === 'vote' && !p.out && p.hasCard && !this.votes.has(p.id),
      },
      reveal: this.phase === 'over' ? this.revealAll() : null,
    };
  }

  revealAll() {
    return this.seats.map((pid, i) => {
      const p = pid ? this.players.get(pid) : null;
      return {
        seat: i + 1,
        name: p ? p.name : '',
        card: p && p.cardIndex >= 0 ? this.cards[p.cardIndex].name : '（未发牌）',
      };
    }).filter((x) => x.name);
  }
}

export default Room;
