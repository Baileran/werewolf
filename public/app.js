/* 身份牌 · 前端逻辑（原生 JS，无依赖） */
'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const PRESETS = [
  ['狼人', '狼人', '预言家', '女巫', '平民', '平民'],
  ['狼人', '狼人', '狼人', '预言家', '女巫', '猎人', '平民', '平民', '平民'],
  ['狼人', '狼人', '狼人', '狼人', '预言家', '女巫', '猎人', '白痴', '平民', '平民', '平民', '平民'],
];

/* 震动反馈：Android 微信/浏览器支持，iOS 会静默忽略 */
const BUZZ = {
  draw: [18, 50, 28],        // 抽到身份
  vote: [22],                // 投票提交成功
  voteStart: [30, 70, 30],   // 投票开始，该看手机了
  out: [90, 70, 90, 70, 160],// 被标记出局
  over: [25, 60, 25, 60, 50],// 游戏结束
};

function buzz(pattern) {
  try {
    if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
  } catch { /* 不支持就算了 */ }
}

const S = {
  ws: null,
  open: false,
  retry: 0,
  queue: [],
  code: '',
  token: '',
  isHost: false,
  view: null,
  screen: 'home',
  peek: null,
  draft: null,
  voteSel: null,
  cardOpen: false,
  cardUntil: 0,
  justDrew: false,
  lastSeq: -1,
};

const LS = {
  get(k, d) {
    try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

/* ---------------------------------------------------------------- 网络 */

function connect() {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  let ws;
  try { ws = new WebSocket(proto + location.host + '/ws'); } catch { return; }
  S.ws = ws;

  ws.onopen = () => {
    S.open = true;
    S.retry = 0;
    if (S.code && S.token) ws.send(JSON.stringify({ t: 'resume', code: S.code, token: S.token }));
    flush();
  };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    handle(m);
  };
  ws.onclose = () => {
    S.open = false;
    if (S.retry < 10) {
      const wait = Math.min(6000, 400 * Math.pow(1.7, S.retry++));
      setTimeout(connect, wait);
    }
  };
  ws.onerror = () => {};
}

function send(obj) {
  if (S.open && S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj));
  else S.queue.push(obj);
}

function flush() {
  if (!S.open) return;
  const q = S.queue.splice(0);
  for (const o of q) S.ws.send(JSON.stringify(o));
}

function handle(m) {
  if (m.t === 'auth') {
    S.code = m.code;
    S.token = m.token;
    S.isHost = !!m.isHost;
    LS.set('ww_sess', { code: m.code, token: m.token });
    return;
  }
  if (m.t === 'state') {
    const prev = S.view;
    S.view = m.view;
    S.code = m.view.code;

    const samePlayer = prev && prev.viewer === 'player'
      && m.view.viewer === 'player' && prev.you.id === m.view.you.id;

    if (samePlayer) {
      const a = prev.you;
      const b = m.view.you;
      if (!a.hasCard && b.hasCard) {
        S.cardOpen = true;
        S.cardUntil = Date.now() + 20000;
        S.justDrew = true;
        buzz(BUZZ.draw);
      }
      if (!a.out && b.out) buzz(BUZZ.out);
      if (!a.voted && b.voted) buzz(BUZZ.vote);
      if (prev.phase !== 'vote' && m.view.phase === 'vote' && b.canVote) buzz(BUZZ.voteStart);
    }
    if (prev && prev.phase !== 'over' && m.view.phase === 'over') buzz(BUZZ.over);

    if (m.view.seq !== S.lastSeq) {
      S.lastSeq = m.view.seq;
      S.voteSel = null;
    }
    S.screen = 'room';
    render();
    return;
  }
  if (m.t === 'peeked') {
    S.peek = m;
    renderSeatPicker(m);
    showScreen('seats');
    return;
  }
  if (m.t === 'error') {
    toast(m.msg || '操作失败');
    if (S.screen === 'seats' && S.peek) send({ t: 'peek', code: S.peek.code });
    return;
  }
  if (m.t === 'kicked' || m.t === 'closed') {
    LS.del('ww_sess');
    S.code = '';
    S.token = '';
    S.view = null;
    S.isHost = false;
    toast(m.msg || '房间已失效');
    showScreen('home');
  }
}

/* ---------------------------------------------------------------- 屏幕 */

function showScreen(name) {
  S.screen = name;
  $('#home').classList.toggle('hidden', name !== 'home');
  $('#seats').classList.toggle('hidden', name !== 'seats');
  $('#room').classList.toggle('hidden', name !== 'room');
}

function render() {
  const v = S.view;
  if (!v) { showScreen('home'); return; }
  $('#rCode').textContent = v.code;
  $('#settingsBtn').classList.toggle('hidden', v.viewer !== 'host');
  if (v.viewer === 'host') renderHost(v);
  else renderPlayer(v);
  showScreen('room');
  const bar = $('#actionbar');
  bar.classList.toggle('empty', !bar.innerHTML.trim());
}

/* ---------------------------------------------------------------- 座位格子 */

function seatTile(s, opts = {}) {
  const cls = ['seat'];
  if (!s.name) cls.push('empty');
  if (s.out) cls.push('out');
  if (opts.me === s.seat) cls.push('me');
  if (opts.sel === s.seat) cls.push('sel');
  if (opts.disabled) cls.push('taken');

  let st = '';
  if (!opts.plain) {
    if (s.out) st = '出局';
    else if (s.name) st = s.hasCard ? '已抽' : '待抽';
  }
  const act = opts.disabled ? '' : (opts.tap ? 'seatTap' : (opts.pick ? 'votePick' : ''));
  return `<button class="${cls.join(' ')}" ${act ? `data-act="${act}" data-seat="${s.seat}"` : ''}>
    <span class="n">${s.seat}</span>
    <span class="nm">${s.name ? esc(s.name) : '空位'}</span>
    ${st ? `<span class="st">${st}</span>` : ''}
  </button>`;
}

/* ---------------------------------------------------------------- 主持人视图 */

const PHASE_TEXT = {
  lobby: '等待玩家', draw: '发牌中', play: '游戏进行中', vote: '投票中', result: '投票结果', over: '游戏结束',
};

function renderHost(v) {
  let html = `<div class="status">
    <span class="tag ${v.phase}">${PHASE_TEXT[v.phase] || ''}</span>
    <span>${v.playerCount}/${v.capacity} 人 · 已抽 ${v.drawnCount}</span>
  </div>`;

  if (v.phase !== 'over') {
    html += `<div class="deckline">身份牌 ${v.capacity} 张：${v.cards.map((c) => esc(c.name)).join('、')}</div>`;
  }

  html += `<div class="seatgrid">${v.players.map((s) => seatTile(s, { tap: true, plain: v.phase === 'lobby' })).join('')}</div>`;

  if (v.result && (v.phase === 'result' || v.phase === 'play')) html += resultBlock(v.result);

  if (v.phase === 'over' && v.reveals) {
    html += `<div class="rlist">${v.reveals
      .filter((r) => r.name)
      .map((r) => `<div class="rrow"><span class="rn">${r.seat} 号</span><span class="rc">${esc(r.card || '未发牌')}</span></div>`)
      .join('')}</div>`;
  }

  if (v.log && v.log.length) {
    html += `<div class="logbox">${v.log.slice(-3).map((l) => `<div class="logline">${esc(l.text)}</div>`).join('')}</div>`;
  }

  $('#view').innerHTML = html;
  $('#actionbar').innerHTML = hostBar(v);
}

function hostBar(v) {
  const dissolve = `<button class="btn ghost block" data-act="dissolve">解散房间</button>`;
  switch (v.phase) {
    case 'lobby': {
      const full = v.playerCount === v.capacity && v.playerCount > 0;
      return `<button class="btn primary block" data-act="startDraw" ${full ? '' : 'disabled'}>
          ${full ? '开始发牌' : `开始发牌 · 还差 ${v.capacity - v.playerCount} 人`}
        </button>
        <button class="btn ghost block" data-act="settings">身份牌设置</button>
        ${dissolve}`;
    }
    case 'draw':
      return `<button class="btn primary block" data-act="forceDraw">全部翻开（${v.drawnCount}/${v.playerCount}）</button>${dissolve}`;
    case 'play':
      return `<button class="btn primary block" data-act="startVote">开始投票</button>
        <button class="btn danger block" data-act="endGame">结束游戏</button>${dissolve}`;
    case 'vote':
      return `<button class="btn primary block" data-act="endVote">提前结束投票（${v.voteProgress.voted}/${v.voteProgress.total}）</button>
        <button class="btn danger block" data-act="endGame">结束游戏</button>${dissolve}`;
    case 'result':
      return `<button class="btn primary block" data-act="closeResult">继续游戏</button>
        <button class="btn danger block" data-act="endGame">结束游戏</button>${dissolve}`;
    case 'over':
      return `<button class="btn primary block" data-act="reset">再来一局</button>${dissolve}`;
    default:
      return '';
  }
}

/* ---------------------------------------------------------------- 玩家视图 */

function renderPlayer(v) {
  const you = v.you;
  let html = '';
  let bar = '';

  if (v.phase === 'lobby') {
    html = `<div class="center">
      <div class="badge">${you.seat}<small>号</small></div>
      <p class="muted">已就位，等待主持人发牌</p>
      <p class="tiny">房间 ${v.code} · ${v.playerCount}/${v.capacity} 人</p>
    </div>`;
    bar = `<button class="btn ghost block" data-act="leave">退出房间</button>`;
  } else if (v.phase === 'draw') {
    if (you.hasCard) {
      html = cardBlock(v) + `<p class="tiny" style="text-align:center">记住身份，别让旁边的人看到</p>`;
    } else {
      html = `<div class="center">
        <div class="badge">${you.seat}<small>号</small></div>
        <button class="drawbtn" data-act="draw">抽 取</button>
        <p class="tiny">点一下，看你的身份牌</p>
      </div>`;
    }
  } else if (v.phase === 'vote') {
    if (you.canVote) {
      html = votePanel(v);
      bar = `<button class="btn primary block" data-act="confirmVote" ${S.voteSel ? '' : 'disabled'}>
          ${S.voteSel ? `投给 ${S.voteSel} 号` : '先选一个人'}
        </button>
        <button class="btn ghost block" data-act="abstain">弃票</button>`;
    } else {
      html = `<div class="center">
        <p class="vtitle">投票中</p>
        <p class="muted">${you.voted ? '你已投票，等待其他人…' : '你无法参与这次投票'}</p>
        <p class="tiny">${v.voteProgress.voted}/${v.voteProgress.total} 人已投</p>
      </div>`;
      bar = `<button class="btn ghost block" data-act="toggleCard">查看我的身份</button>`;
    }
  } else if (v.phase === 'result') {
    html = resultBlock(v.result) + cardMini(v);
  } else if (v.phase === 'over') {
    html = revealBlock(v);
    bar = `<button class="btn ghost block" data-act="leave">退出房间</button>`;
  } else {
    html = cardBlock(v) + `<p class="tiny" style="text-align:center">身份已确认 · 听主持人安排</p>`;
  }

  if (you.out && v.phase !== 'over') {
    html += `<div class="outlayer">
      <div class="outmark">☾</div>
      <div class="outtext">你已出局</div>
      <div class="outsub">可以继续旁观，等主持人宣布结果</div>
      <button class="btn ghost small" data-act="showMyCard">查看我的身份</button>
    </div>`;
  }

  $('#view').innerHTML = html;
  $('#actionbar').innerHTML = bar;
}

function cardBlock(v) {
  const open = S.cardOpen && Date.now() < S.cardUntil;
  const anim = S.justDrew;
  S.justDrew = false;
  const name = v.you.card ? v.you.card.name : '未发牌';
  return `<div class="cardwrap">
    <div class="idcard ${open ? '' : 'covered'} ${anim ? 'reveal' : ''}" data-act="toggleCard">
      <div class="ctop">${v.you.seat} 号</div>
      <div class="cname">${open ? esc(name) : '•••'}</div>
      <div class="cfoot">${open ? '仅自己可见 · 点击收起' : '点击查看身份'}</div>
    </div>
  </div>`;
}

function cardMini(v) {
  if (!v.you.card) return '';
  return `<div class="cardwrap" style="flex:none;padding:0">
    <div class="idcard" style="width:150px;aspect-ratio:1.42;border-radius:16px">
      <div class="ctop" style="letter-spacing:2px">${v.you.seat} 号</div>
      <div class="cname" style="font-size:22px;letter-spacing:4px">${esc(v.you.card.name)}</div>
    </div>
  </div>`;
}

function votePanel(v) {
  const you = v.you;
  const tiles = v.players.map((s) => {
    const disabled = !s.name || s.out || s.seat === you.seat;
    return seatTile(s, { pick: true, disabled, sel: S.voteSel, me: you.seat, plain: true });
  }).join('');
  return `<div class="vwrap">
    <p class="vtitle">投 票</p>
    <p class="vsub">选一个你想放逐的人 · 只能投一次</p>
    <div class="seatgrid">${tiles}</div>
  </div>`;
}

function resultBlock(r) {
  if (!r) return '';
  const max = Math.max(1, ...r.rows.map((x) => x.count));
  const rows = r.rows.map((x) => `<div class="barrow">
      <span class="bs">${x.seat} 号</span>
      <div class="bar"><i style="width:${Math.max(6, Math.round((x.count / max) * 100))}%"></i></div>
      <span class="bv">${x.count} 票</span>
    </div>`).join('');
  const detail = r.detail.map((d) => `<div>${d.from} 号 → ${d.to == null ? '弃票' : d.to + ' 号'}</div>`).join('');
  return `<div class="resultwrap">
    <p class="vtitle">投票结果</p>
    ${r.tie && r.rows.length ? '<p class="vsub">出现平票，由主持人判定</p>' : ''}
    <div class="barlist">${rows || '<p class="dim" style="text-align:center">没有有效票</p>'}</div>
    <p class="tiny">共 ${r.voted} 人投票 · 弃票 ${r.abstain}</p>
    ${detail ? `<details class="detail"><summary>查看明细</summary>${detail}</details>` : ''}
  </div>`;
}

function revealBlock(v) {
  const rows = (v.reveal || []).map((r) => `<div class="rrow ${r.seat === v.you.seat ? 'me' : ''}">
      <span class="rn">${r.seat} 号</span>
      <span class="rc">${esc(r.card)}</span>
    </div>`).join('');
  return `<div class="rwrap">
    <p class="vtitle">身份公开</p>
    <div class="rlist">${rows}</div>
  </div>`;
}

/* ---------------------------------------------------------------- 选序号 */

function renderSeatPicker(p) {
  $('#seatSub').textContent = `房间 ${p.code} · 共 ${p.capacity} 个位置`;
  const taken = new Set(p.taken);
  let html = '';
  for (let i = 1; i <= p.capacity; i++) {
    const t = taken.has(i);
    html += `<button class="seat ${t ? 'taken' : ''}" ${t ? 'disabled' : ''} data-act="pickSeat" data-seat="${i}">
      <span class="n">${i}</span>
      <span class="nm">${t ? '已被占' : '空位'}</span>
    </button>`;
  }
  $('#seatGrid').innerHTML = html;
}

/* ---------------------------------------------------------------- 弹层 */

function openSeatSheet(seat) {
  const v = S.view;
  const p = v.players.find((x) => x.seat === seat);
  if (!p || !p.name) return;
  const r = (v.reveals || []).find((x) => x.seat === seat);

  let html = `<div class="sheet-title">${seat} 号 · ${esc(p.name)}</div>
    <div class="sheet-sub">${p.hasCard ? '已抽取身份' : '未抽取'} · ${p.out ? '已出局' : '存活中'}${p.connected ? '' : ' · 已离线'}</div>`;

  if (r && r.card) html += `<div class="sheet-identity">身份：${esc(r.card)}</div>`;

  if (v.phase === 'lobby') {
    html += `<button class="btn danger block" data-act="kick" data-seat="${seat}">移出房间</button>`;
  } else if (['play', 'vote', 'result'].includes(v.phase)) {
    html += p.out
      ? `<button class="btn block" data-act="setOut" data-seat="${seat}" data-out="0">恢复存活</button>`
      : `<button class="btn danger block" data-act="setOut" data-seat="${seat}" data-out="1">标记出局</button>`;
  }

  html += `<button class="btn ghost block" data-act="closeSheet">关闭</button>`;
  $('#sheetCard').innerHTML = html;
  $('#sheet').classList.remove('hidden');
}

function closeSheet() { $('#sheet').classList.add('hidden'); }
function closeModal() { $('#modal').classList.add('hidden'); }

function showMyCard() {
  const v = S.view;
  if (!v || v.viewer !== 'player' || !v.you.card) return;
  $('#modalCard').innerHTML = `
    <div class="sethead"><b>我的身份</b></div>
    <div class="sheet-identity" style="text-align:center;font-size:28px;letter-spacing:10px;padding:28px 0">${esc(v.you.card.name)}</div>
    <div class="tiny" style="text-align:center">${v.you.seat} 号 · 别给别人看到</div>
    <button class="btn ghost block" data-act="closeModal">关闭</button>`;
  $('#modal').classList.remove('hidden');
}

function confirmEndGame() {
  $('#modalCard').innerHTML = `
    <div class="sethead"><b>结束游戏</b></div>
    <div class="hintbox">所有人都会看到每个序号对应的身份牌。确定现在结束吗？</div>
    <button class="btn primary block" data-act="endGameDo">确定结束</button>
    <button class="btn ghost block" data-act="closeModal">取消</button>`;
  $('#modal').classList.remove('hidden');
}

function confirmDissolve() {
  $('#modalCard').innerHTML = `
    <div class="sethead"><b>解散房间</b></div>
    <div class="hintbox">房间里的所有人都会被移出，本局数据清空，房间号作废。确定解散吗？</div>
    <button class="btn danger block" data-act="dissolveDo">确定解散</button>
    <button class="btn ghost block" data-act="closeModal">取消</button>`;
  $('#modal').classList.remove('hidden');
}

/* ---------------------------------------------------------------- 卡牌设置 */

function openSettings() {
  const v = S.view;
  if (!v || v.viewer !== 'host') return;
  if (v.phase !== 'lobby') { toast('发牌后就不能改卡牌了，等下一局'); return; }
  S.draft = v.cards.map((c) => c.name);
  renderSettings();
  $('#modal').classList.remove('hidden');
}

function renderSettings() {
  const rows = S.draft.map((name, i) => `
    <div class="cardrow">
      <span class="idx">${i + 1}</span>
      <input data-i="${i}" value="${esc(name)}" maxlength="6" placeholder="身份名称" autocomplete="off" />
      <button class="del" data-act="delCard" data-i="${i}">×</button>
    </div>`).join('');

  const decks = LS.get('ww_decks', []);
  const deckHtml = decks.length
    ? decks.map((d, i) => `<span class="deckchip" data-act="loadDeck" data-i="${i}">${esc(d.name)}<span class="x" data-act="delDeck" data-i="${i}">×</span></span>`).join('')
    : '<span class="tiny">还没有保存过卡组</span>';

  $('#modalCard').innerHTML = `
    <div class="sethead"><b>身份牌设置</b><button class="btn small primary" data-act="saveSettings">完成</button></div>
    <div class="hintbox">卡牌数量 = 座位数量。玩家按序号入座，发牌时一人一张。</div>
    <div class="presets">
      <button data-act="preset" data-i="0">6 人局</button>
      <button data-act="preset" data-i="1">9 人局</button>
      <button data-act="preset" data-i="2">12 人局</button>
    </div>
    <div class="cardlist">${rows}</div>
    <button class="btn ghost block" data-act="addCard">+ 添加身份牌</button>
    <div class="deckbar">
      <input id="deckName" maxlength="10" placeholder="给这套牌起个名字" autocomplete="off" />
      <button class="btn small" data-act="saveDeck">存为卡组</button>
    </div>
    <div class="decks">${deckHtml}</div>`;
}

function saveSettings() {
  const v = S.view;
  const names = S.draft.map((s) => s.trim()).filter(Boolean);
  if (names.length < 2) return toast('至少要 2 张卡牌');
  if (names.length > 20) return toast('最多 20 张卡牌');
  if (names.length < v.playerCount) return toast(`已经有 ${v.playerCount} 人进房，卡牌不能少于这个数`);
  if (names.length < v.capacity) {
    for (let i = names.length; i < v.capacity; i++) {
      const p = v.players.find((x) => x.seat === i + 1);
      if (p && p.name) return toast('要减少的座位上还有玩家');
    }
  }
  send({ t: 'setCards', cards: names });
  closeModal();
}

function saveDeck() {
  const input = $('#deckName');
  const decks = LS.get('ww_decks', []);
  const name = (input && input.value.trim()) || `卡组 ${decks.length + 1}`;
  const names = S.draft.map((s) => s.trim()).filter(Boolean);
  if (names.length < 2) return toast('至少要 2 张卡牌');
  const i = decks.findIndex((d) => d.name === name);
  const item = { name, cards: names };
  if (i >= 0) decks[i] = item;
  else decks.push(item);
  LS.set('ww_decks', decks);
  renderSettings();
  toast(`已保存卡组「${name}」`);
}

function loadDeck(i) {
  const decks = LS.get('ww_decks', []);
  if (!decks[i]) return;
  S.draft = decks[i].cards.slice();
  renderSettings();
  toast(`已载入「${decks[i].name}」`);
}

function delDeck(i) {
  const decks = LS.get('ww_decks', []);
  decks.splice(i, 1);
  LS.set('ww_decks', decks);
  renderSettings();
}

/* ---------------------------------------------------------------- 杂项 */

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2400);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 继续用兜底方案 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function copyInvite() {
  const url = location.origin + location.pathname + '?c=' + S.code;
  const ok = await copyText(url);
  if (ok) toast('邀请链接已复制，发到微信群吧');
  else {
    $('#modalCard').innerHTML = `
      <div class="sethead"><b>邀请链接</b></div>
      <div class="hintbox" style="word-break:break-all;user-select:all">${esc(url)}</div>
      <div class="tiny">长按上面的链接复制，或者直接把房间码 <b>${S.code}</b> 发到群里。</div>
      <button class="btn ghost block" data-act="closeModal">关闭</button>`;
    $('#modal').classList.remove('hidden');
  }
}

function doCreate() {
  const name = ($('#nameInput').value || '').trim().slice(0, 8) || '主持人';
  LS.set('ww_name', name);
  send({ t: 'create', name });
}

function doJoin() {
  const code = (($('#codeInput').value || '') + '').replace(/\D/g, '').slice(0, 4);
  if (code.length !== 4) return toast('请输入 4 位房间码');
  send({ t: 'peek', code });
}

function doPickSeat(seat) {
  if (!S.peek) return;
  const typed = ($('#nameInput').value || '').trim().slice(0, 8);
  send({ t: 'join', code: S.peek.code, name: typed || `${seat} 号`, seat });
}

function doLeaveLocal() {
  LS.del('ww_sess');
  S.view = null;
  S.code = '';
  S.token = '';
  S.isHost = false;
  showScreen('home');
}

function doLeave() {
  send({ t: 'leave' });
  doLeaveLocal();
}

function toggleCard() {
  if (S.cardOpen) S.cardOpen = false;
  else { S.cardOpen = true; S.cardUntil = Date.now() + 15000; }
  render();
}

/* ---------------------------------------------------------------- 事件 */

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const seat = Number(el.dataset.seat || 0);
  const idx = Number(el.dataset.i || 0);

  switch (act) {
    case 'create': doCreate(); break;
    case 'join': doJoin(); break;
    case 'back': showScreen('home'); break;
    case 'pickSeat': doPickSeat(seat); break;
    case 'copy': copyInvite(); break;
    case 'settings': openSettings(); break;
    case 'startDraw': send({ t: 'startDraw' }); break;
    case 'forceDraw': send({ t: 'forceDraw' }); break;
    case 'startVote': send({ t: 'startVote' }); break;
    case 'endVote': send({ t: 'endVote' }); break;
    case 'closeResult': send({ t: 'closeResult' }); break;
    case 'endGame': confirmEndGame(); break;
    case 'endGameDo': send({ t: 'endGame' }); closeModal(); break;
    case 'dissolve': confirmDissolve(); break;
    case 'dissolveDo': send({ t: 'leave' }); closeModal(); doLeaveLocal(); break;
    case 'reset': send({ t: 'reset' }); break;
    case 'seatTap': openSeatSheet(seat); break;
    case 'setOut': send({ t: 'setOut', seat, out: el.dataset.out === '1' }); closeSheet(); break;
    case 'kick': send({ t: 'kick', seat }); closeSheet(); break;
    case 'closeSheet': closeSheet(); break;
    case 'closeModal': closeModal(); break;
    case 'showMyCard': showMyCard(); break;
    case 'draw': send({ t: 'draw' }); break;
    case 'votePick': S.voteSel = seat; render(); break;
    case 'confirmVote': if (S.voteSel) send({ t: 'vote', seat: S.voteSel }); break;
    case 'abstain': send({ t: 'vote', seat: null }); break;
    case 'toggleCard': toggleCard(); break;
    case 'leave': doLeave(); break;
    case 'saveSettings': saveSettings(); break;
    case 'addCard': S.draft.push(''); renderSettings(); break;
    case 'delCard': S.draft.splice(idx, 1); renderSettings(); break;
    case 'preset': S.draft = PRESETS[idx].slice(); renderSettings(); break;
    case 'saveDeck': saveDeck(); break;
    case 'loadDeck': loadDeck(idx); break;
    case 'delDeck': delDeck(idx); break;
    default: break;
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.matches('#modalCard .cardrow input') && S.draft) {
    const i = Number(t.dataset.i);
    if (i >= 0 && i < S.draft.length) S.draft[i] = t.value;
  }
});

$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !S.open) {
    if (!S.ws || S.ws.readyState > 1) { S.retry = 0; connect(); }
  }
});

/* 卡片自动收起 */
setInterval(() => {
  if (S.cardOpen && Date.now() > S.cardUntil) {
    S.cardOpen = false;
    if (S.view && S.screen === 'room') render();
  }
}, 1000);

/* ---------------------------------------------------------------- 启动 */

function init() {
  const savedName = LS.get('ww_name', '');
  if (savedName) $('#nameInput').value = savedName;

  const params = new URLSearchParams(location.search);
  const c = (params.get('c') || '').replace(/\D/g, '').slice(0, 4);
  if (c) $('#codeInput').value = c;

  const sess = LS.get('ww_sess', null);
  if (sess && sess.code && sess.token) {
    S.code = sess.code;
    S.token = sess.token;
  }

  showScreen('home');
  connect();

  if (c.length === 4 && !sess) {
    setTimeout(() => { if (!S.view && S.screen === 'home') doJoin(); }, 300);
  }
}

init();
