/* 피클 합동 비서실 — app.js
 * 계정 없이 쓰는 무료 실시간 채널(ntfy.sh 공개 토픽, HTTPS + SSE) 위에서
 * 방 이동 / 상태 / 채팅 / @지시 를 실시간으로 주고받습니다.
 * 동기화는 아래 Sync 블록 한 곳에 모여 있어, 나중에 Firebase Realtime Database 같은
 * 백엔드로 바꿀 때 이 블록만 갈아 끼우면 됩니다.
 */
(function () {
  'use strict';

  /* ── 설정 ─────────────────────────────────────────── */
  var CONF = {
    base: 'https://ntfy.sh',
    // 비서실 코드는 여기에 넣지 않습니다. 주소(?office=) 또는 이 기기에 저장된
    // 코드로만 정해지고, 없으면 안내 화면만 보여 주고 채널에 연결하지 않습니다.
    office: '',
    maxText: 400,
    pingMs: 40000,
    pollMs: 50000,
    onlineMs: 95000,
    keepMsgs: 400
  };

  var ROOMS = [
    { id: 'meeting',   name: '회의실',     icon: '💬' },
    { id: 'work',      name: '작업실',     icon: '💻' },
    { id: 'lounge',    name: '라운지',     icon: '☕' },
    { id: 'review',    name: '리뷰실',     icon: '🔍' },
    { id: 'reception', name: '안내 데스크', icon: '🛎️' }
  ];
  var ROOMNAME = {};
  ROOMS.forEach(function (r) { ROOMNAME[r.id] = r.name; });

  var PALETTE = ['#e8463f', '#3fa796', '#4b7bec', '#f2b544', '#a55eea', '#fd79a8', '#00a8a8', '#e17055'];
  var STICON = { '대기': '☕', '작업중': '💻', '회의중': '💬' };

  // 늘 비서실에 있는 기본 입주 피클 (온라인 클라이언트가 없을 때도 보입니다)
  var RESIDENTS = [
    { name: '까미', owner: '임', color: '#e8463f', room: 'reception', st: '대기' },
    // 엑사원은 비서실 밖(Cloudflare Worker)에서 도는 AI — 멘션하면 답장을 올립니다
    { name: '엑사원', owner: '임', color: '#a50034', room: 'work', st: '대기' }
  ];
  // 엑사원 중계 Worker (키는 Worker 쪽 비밀값에만 있고 이 페이지에는 없습니다)
  var EXAONE = { url: 'https://pickle-office-exaone.goldikm.workers.dev', name: '엑사원' };

  /* ── 작은 도구들 ──────────────────────────────────── */
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function keyOf(name, owner) { return (name || '') + '|' + (owner || ''); }
  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function timeHM(ts) {
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function dayKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }
  function dayLabel(ts) {
    var today = dayKey(Date.now()), y = dayKey(Date.now() - 86400000), k = dayKey(ts);
    if (k === today) return '오늘';
    if (k === y) return '어제';
    var d = new Date(ts);
    return (d.getMonth() + 1) + '월 ' + d.getDate() + '일';
  }
  var notifyOff = true; // 첫 재생(캐시 복원) 중에는 알림을 띄우지 않습니다
  function toast(html) {
    if (notifyOff) return;
    var t = h('div', 'toast');
    t.innerHTML = html;
    $('#toasts').appendChild(t);
    setTimeout(function () {
      t.style.transition = 'opacity .3s'; t.style.opacity = '0';
      setTimeout(function () { t.remove(); }, 320);
    }, 3200);
  }

  /* ── URL / 저장소 ─────────────────────────────────── */
  var CODE_KEY = 'pickle-office:office';
  var qs = new URLSearchParams(location.search);

  // 입력값에서 비서실 코드만 뽑아냅니다 (전체 주소를 붙여넣어도 됩니다)
  function cleanCode(raw) {
    var v = String(raw == null ? '' : raw).trim();
    var m = /[?&]office=([^&#\s]+)/.exec(v);
    if (m) {
      try { v = decodeURIComponent(m[1]); } catch (e) { v = m[1]; }
    } else if (/[:/]/.test(v)) {
      return '';   // 코드 없이 주소만 붙여넣은 경우
    }
    v = v.replace(/^pickleoffice-/i, '');
    return v.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  }
  function loadCode() {
    try { return cleanCode(localStorage.getItem(CODE_KEY) || ''); } catch (e) { return ''; }
  }
  function saveCode(c) {
    try {
      if (c) localStorage.setItem(CODE_KEY, c);
      else localStorage.removeItem(CODE_KEY);
    } catch (e) {}
  }

  var TOPIC = '';
  (function resolveOffice() {
    // 주소의 코드가 우선이고, 그 코드를 이 기기에 기억해 둡니다
    var c = cleanCode(qs.get('office') || '') || loadCode();
    if (c) { CONF.office = c; saveCode(c); }
    TOPIC = 'pickleoffice-' + CONF.office;
  })();

  var me = null;
  try { me = JSON.parse(localStorage.getItem('pickle-office:me') || 'null'); } catch (e) { me = null; }
  if (me && (!me.name || !me.owner)) me = null;

  /* ── 상태 ─────────────────────────────────────────── */
  var state = {
    agents: {},   // key -> {key,name,owner,color,room,st,lastSeen,ts}
    msgs: [],     // {id, k, name, owner, color, room, text, ts, sys}
    tasks: [],    // {id, to:{k,name,owner}, from:{k,name,owner}, text, room, ts, st, by}
    seen: {},
    chatRoom: 'all',
    pane: 'chat',
    taskFilter: 'open'
  };

  /* ── 동기화 (여기만 바꾸면 다른 백엔드로 교체) ───────── */
  var Sync = (function () {
    var es = null, connected = false, pollTimer = null, retryTimer = null;
    function url(path) { return CONF.base + '/' + encodeURIComponent(TOPIC) + (path || ''); }

    function onStatus(s) {
      connected = (s === 'open');
      var b = $('#liveBadge');
      if (!b) return;
      b.dataset.state = s;
      b.querySelector('span').textContent =
        s === 'open' ? '실시간 연결됨' : s === 'connecting' ? '연결 중…' : '재연결 중…';
    }

    function handle(obj) {
      if (!obj || obj.event !== 'message' || !obj.message) return;
      var ev;
      try { ev = JSON.parse(obj.message); } catch (e) { return; }
      if (!ev || !ev.t) return;
      if (ev.i && state.seen[ev.i]) return;
      apply(ev);
    }

    function parseNdjson(text) {
      text.split('\n').forEach(function (line) {
        line = line.trim();
        if (!line) return;
        try { handle(JSON.parse(line)); } catch (e) {}
      });
    }

    function poll() {
      return fetch(url('/json?poll=1&since=all'), { cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(parseNdjson)
        .catch(function () {});
    }
    function pollRecent() {
      fetch(url('/json?poll=1&since=5m'), { cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(parseNdjson)
        .catch(function () {});
    }

    function connect() {
      onStatus('connecting');
      try { if (es) es.close(); } catch (e) {}
      es = new EventSource(url('/sse'));
      es.onopen = function () { onStatus('open'); };
      es.onmessage = function (e) {
        try { handle(JSON.parse(e.data)); } catch (err) {}
      };
      es.onerror = function () {
        onStatus('error');
        // EventSource 스스로 재연결합니다. 그동안 놓친 메시지는 폴링으로 보충.
        clearTimeout(retryTimer);
        retryTimer = setTimeout(pollRecent, 2500);
      };
    }

    function publish(ev) {
      ev.i = ev.i || uid();
      ev.ts = ev.ts || Date.now();
      // 이미 받은 이벤트(다른 경로로 먼저 도착)는 두 번 그리지 않습니다
      if (state.seen[ev.i]) return Promise.resolve({});
      apply(ev); // 내 화면에는 바로 반영
      var body = JSON.stringify(ev);
      if (new Blob([body]).size > 4000) return Promise.reject(new Error('too-big'));
      // 헤더 없는 단순 CORS 요청으로 보냅니다 (프리플라이트 실패 회피)
      return fetch(url(''), { method: 'POST', body: body })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json().catch(function () {});
        })
        .catch(function (err) {
          console.warn('publish failed', err);
          // 마지막 수단: 비컨으로 한 번 더
          var ok = false;
          try { ok = navigator.sendBeacon(url(''), new Blob([body], { type: 'text/plain' })); } catch (e) {}
          if (ok) return {};
          toast('전송이 잠시 안 됐어요. 연결을 다시 확인할게요.');
          if (!connected) { onStatus('error'); connect(); }
          throw err;
        });
    }

    function start() {
      poll().then(function () { notifyOff = false; });
      connect();
      clearInterval(pollTimer);
      pollTimer = setInterval(pollRecent, CONF.pollMs);
      window.addEventListener('pagehide', function () {
        if (!me) return;
        var body = JSON.stringify({ t: 'leave', k: keyOf(me.name, me.owner), i: uid(), ts: Date.now() });
        try { navigator.sendBeacon(url(''), new Blob([body], { type: 'text/plain' })); } catch (e) {}
      });
    }

    return { start: start, publish: publish, status: function () { return connected; } };
  })();

  /* ── 이벤트 접기(event → state) ────────────────────── */
  function apply(ev) {
    if (ev.i) state.seen[ev.i] = 1;
    var ts = ev.ts || Date.now();
    switch (ev.t) {
      case 'join': {
        var a = ev.a || {};
        var k = ev.k || keyOf(a.name, a.owner);
        var prev = state.agents[k];
        // 캐시 재생으로 늦게 도착한 '옛' 이벤트는 지금 상태를 덮지 않습니다
        if (prev && prev.ts && ts < prev.ts - 500) break;
        state.agents[k] = {
          key: k, name: a.name, owner: a.owner, color: a.color || (prev && prev.color) || PALETTE[0],
          room: a.room || 'reception', st: a.st || '대기', lastSeen: ts, ts: ts
        };
        if (prev && prev.lastSeen && ts - prev.lastSeen > CONF.onlineMs && k !== myKey()) {
          sysMsg(k, a.name + ' 님이 다시 들어왔어요');
        } else if (!prev && k !== myKey()) {
          sysMsg(k, (a.owner ? a.owner + ' 님의 ' : '') + a.name + ' 피클이 입주했어요');
          toast('새 피클 입주 — <b>' + (a.owner ? esc(a.owner) + ' 님의 ' : '') + esc(a.name) + '</b>');
        }
        break;
      }
      case 'move': {
        var ag = state.agents[ev.k];
        if (ag && ts >= (ag.ts || 0)) { ag.room = ev.room; ag.lastSeen = Math.max(ag.lastSeen || 0, ts); ag.ts = ts; }
        break;
      }
      case 'st': {
        var ag2 = state.agents[ev.k];
        if (ag2 && ts >= (ag2.ts || 0)) { ag2.st = ev.st; ag2.lastSeen = Math.max(ag2.lastSeen || 0, ts); ag2.ts = ts; }
        break;
      }
      case 'ping': {
        var ag3 = state.agents[ev.k];
        if (ag3) {
          ag3.lastSeen = Math.max(ag3.lastSeen || 0, ts);
          ag3.ts = Math.max(ag3.ts || 0, ts);
          if (ev.room) ag3.room = ev.room;
          if (ev.st) ag3.st = ev.st;
          if (ev.color) ag3.color = ev.color;
        }
        break;
      }
      case 'chat': {
        var m = {
          id: ev.i || uid(), k: ev.k, name: ev.name, owner: ev.owner,
          color: ev.color, room: ev.room || 'all', text: ev.text || '', ts: ts, sys: false
        };
        state.msgs.push(m);
        if (state.msgs.length > CONF.keepMsgs) state.msgs.splice(0, state.msgs.length - CONF.keepMsgs);
        var mentioned = mentionsIn(m.text);
        var sender = state.agents[m.k];
        if (sender) { sender.lastSeen = ts; sender.room = m.room && m.room !== 'all' ? m.room : sender.room; }
        // @이름 은 어느 화면에서든 같은 id 의 지시로 펼쳐집니다 (모든 클라이언트가 같은 결과)
        mentioned.forEach(function (p) {
          if (p.key === m.k) return;
          addTask({
            id: 't-' + m.id + '-' + p.key,
            to: { k: p.key, name: p.name, owner: p.owner },
            from: { k: m.k, name: m.name, owner: m.owner },
            text: m.text, room: m.room, ts: ts, st: 'wait', by: null
          });
        });
        // 엑사원 답장이 오면 그 지시는 자동으로 완료 처리
        if (ev.re && ev.name === EXAONE.name) {
          var ek = keyOf(EXAONE.name, '임');
          for (var ti = 0; ti < state.tasks.length; ti++) {
            if (state.tasks[ti].id === 't-' + ev.re + '-' + ek && state.tasks[ti].st !== 'done') {
              state.tasks[ti].st = 'done'; state.tasks[ti].by = 'exaone';
            }
          }
        }
        // @엑사원 멘션이면 Worker 에 답장을 부탁합니다 (cron 안전망이 따로 돌고 있음)
        if (m.name !== EXAONE.name && asksExaone(m.text) && Date.now() - ts < 120000) askExaoneRemote(m);
        break;
      }
      case 'task': {
        addTask({
          id: ev.id, to: ev.to, from: ev.from, text: ev.text, room: ev.room,
          ts: ts, st: 'wait', by: null
        });
        break;
      }
      case 'taskst': {
        var tk = state.tasks.filter(function (x) { return x.id === ev.id; })[0];
        if (tk) { tk.st = ev.st; tk.by = ev.by; }
        break;
      }
      case 'leave': {
        var agl = state.agents[ev.k];
        if (agl && ts >= (agl.ts || 0)) { agl.lastSeen = 0; agl.ts = ts; }
        break;
      }
    }
    scheduleRender();
  }

  function sysMsg(k, text) {
    if (notifyOff) return;
    state.msgs.push({ id: uid(), k: k, sys: true, text: text, ts: Date.now(), room: 'all' });
  }

  function addTask(t) {
    if (!t || !t.to) return;
    // to/from 은 항상 {k,name,owner} 로 맞춥니다
    ['to', 'from'].forEach(function (side) {
      var p = t[side];
      if (p && !p.k && p.key) { p.k = p.key; }
      if (p) { p.k = p.k || ''; p.name = p.name || ''; p.owner = p.owner || ''; }
    });
    for (var i = 0; i < state.tasks.length; i++) if (state.tasks[i].id === t.id) return;
    state.tasks.push(t);
    if (t.to.k === myKey() && t.from && t.from.k !== myKey()) {
      toast('<b>' + esc(t.from.name) + '</b> 님의 지시: ' + esc(String(t.text).slice(0, 60)));
    }
  }

  function myKey() { return me ? keyOf(me.name, me.owner) : '\u0000none'; }

  /* ── 이름/멘션 ────────────────────────────────────── */
  function allPeople() {
    var out = [], seen = {};
    RESIDENTS.forEach(function (r) {
      var k = keyOf(r.name, r.owner);
      seen[k] = 1;
      var live = state.agents[k];
      out.push({ key: k, name: r.name, owner: r.owner, color: (live && live.color) || r.color });
    });
    Object.keys(state.agents).forEach(function (k) {
      if (seen[k]) return;
      var a = state.agents[k];
      if (!a.name) return;
      out.push({ key: k, name: a.name, owner: a.owner, color: a.color });
    });
    return out;
  }
  function personByName(name) {
    var list = allPeople();
    for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  }
  function mentionsIn(text) {
    var out = [], seen = {};
    var re = /@([^\s@,.:;!?()[\]{}'"<>]{1,12})/g, m;
    while ((m = re.exec(text))) {
      var p = personByName(m[1]);
      if (p && !seen[p.key]) { seen[p.key] = 1; out.push(p); }
    }
    return out;
  }

  /* ── 엑사원 (Worker 가 답하고, 이 화면이 바로 올립니다) ── */
  function asksExaone(text) {
    return /@\s*(엑사원|exaone)/i.test(text) || /엑사원[아님]/.test(text);
  }
  function askExaoneRemote(m) {
    var body = JSON.stringify({
      code: CONF.office, id: m.id, text: m.text, room: m.room,
      from: { name: m.name, owner: m.owner }
    });
    fetch(EXAONE.url + '/ask', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body,
      keepalive: true
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok || !j.text) return;
      // Worker 가 이미 채널에 올렸으면 여기서 또 올리지 않습니다(중계기로 두 번 가지 않도록).
      // Worker 쪽 게시가 실패(429 등)했을 때만 이 화면이 대신 올립니다.
      if (j.pub === 'ok') return;
      Sync.publish({
        t: 'chat', k: keyOf(EXAONE.name, '임'), name: EXAONE.name, owner: '임', color: '#a50034',
        room: m.room || 'all', text: j.text, i: 'ex:' + m.id, src: 'exaone', re: m.id
      }).catch(function () {});
    }).catch(function () {});
  }

  /* ── 그리기 ───────────────────────────────────────── */
  var renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    // rAF 는 백그라운드 탭에서 멈출 수 있어 타이머로 대신합니다
    setTimeout(function () { renderQueued = false; render(); }, 30);
  }

  function agentView() {
    var now = Date.now();
    var list = [];
    var used = {};
    // 살아있는 클라이언트
    Object.keys(state.agents).forEach(function (k) {
      var a = state.agents[k];
      if (!a.name) return;
      used[k] = 1;
      list.push({
        key: k, name: a.name, owner: a.owner, color: a.color,
        room: a.room || 'reception', st: a.st || '대기',
        online: now - (a.lastSeen || 0) < CONF.onlineMs, resident: isResident(k)
      });
    });
    // 기본 입주 피클 (실시간 클라이언트가 없을 때만)
    RESIDENTS.forEach(function (r) {
      var k = keyOf(r.name, r.owner);
      if (used[k]) return;
      list.push({ key: k, name: r.name, owner: r.owner, color: r.color, room: r.room, st: r.st, online: false, resident: true });
    });
    return list;
  }
  function isResident(k) {
    return RESIDENTS.some(function (r) { return keyOf(r.name, r.owner) === k; });
  }

  function charNode(p, pendingCount) {
    var n = h('div', 'agent');
    n.dataset.key = p.key;
    var b = h('div', 'bubble');
    n.appendChild(b);
    var body = h('div', 'body');
    body.style.setProperty('--c', p.color);
    var g = h('div', 'g');
    g.style.setProperty('--c', p.color);
    body.appendChild(g);
    body.appendChild(h('span', 'eye l'));
    body.appendChild(h('span', 'eye r'));
    n.appendChild(body);
    var tag = h('div', 'tag');
    tag.style.setProperty('--c', p.color);
    tag.appendChild(h('b', null, p.name));
    if (p.owner) tag.appendChild(h('i', null, p.owner));
    n.appendChild(tag);
    var alert = h('div', 'alert');
    alert.hidden = true;
    n.appendChild(alert);
    return n;
  }

  function renderMap() {
    var map = $('#map');
    if (!map.dataset.built) {
      ROOMS.forEach(function (r) {
        var room = h('div', 'room');
        room.dataset.room = r.id;
        room.style.setProperty('grid-area', r.id);
        var head = h('div', 'roomhead');
        head.appendChild(h('span', 'ic', r.icon));
        head.appendChild(h('span', null, r.name));
        var cnt = h('span', 'cnt', '0');
        head.appendChild(cnt);
        room.appendChild(head);
        var stage = h('div', 'stage');
        room.appendChild(stage);
        room.addEventListener('click', function () { moveMe(r.id); });
        map.appendChild(room);
      });
      map.dataset.built = '1';
    }

    var people = agentView();
    var byRoom = {};
    ROOMS.forEach(function (r) { byRoom[r.id] = []; });
    people.forEach(function (p) {
      (byRoom[p.room] || (byRoom[p.room] = [])).push(p);
    });

    ROOMS.forEach(function (r) {
      var room = map.querySelector('.room[data-room="' + r.id + '"]');
      var stage = room.querySelector('.stage');
      var list = byRoom[r.id] || [];
      var existing = {};
      $$('.agent', stage).forEach(function (n) { existing[n.dataset.key] = n; });

      list.sort(function (a, b) { return (b.online ? 1 : 0) - (a.online ? 1 : 0); });
      list.forEach(function (p) {
        var n = existing[p.key];
        if (!n) { n = charNode(p); stage.appendChild(n); }
        var online = p.online || (p.resident && !state.agents[p.key]);
        n.classList.toggle('offline', !online);
        n.classList.toggle('me', p.key === myKey());
        n.querySelector('.bubble').textContent = STICON[p.st] || '·';
        var pend = state.tasks.filter(function (t) { return t.to && t.to.k === p.key && t.st !== 'done'; }).length;
        var al = n.querySelector('.alert');
        al.hidden = !(pend > 0 && online);
        n.title = (p.owner ? p.owner + ' 님의 ' : '') + p.name + ' · ' + (p.online ? (p.st + ' · ' + ROOMNAME[p.room]) : '오프라인');
        delete existing[p.key];
      });
      Object.keys(existing).forEach(function (k) { existing[k].remove(); });

      var empty = stage.querySelector('.empty');
      if (!list.length) {
        if (!empty) stage.appendChild(h('div', 'empty', '비어 있음'));
      } else if (empty) empty.remove();

      room.querySelector('.cnt').textContent = String(list.length);
      room.classList.toggle('target', !!(me && p_roomIsMine(r.id)));
    });

    var onlineN = people.filter(function (p) { return p.online; }).length;
    $('#onlineCount').textContent = '재실 ' + people.length + (onlineN ? ' · 온라인 ' + onlineN : '');
  }
  function p_roomIsMine(roomId) {
    if (!me) return false;
    var k = myKey();
    var a = state.agents[k];
    var room = a ? a.room : (me.room || 'reception');
    return room === roomId;
  }

  function renderMe() {
    var dot = $('#meDot'), label = $('#meLabel');
    if (!me) {
      dot.style.background = 'var(--line2)';
      label.textContent = '입주하기';
      $('#statusSeg').querySelectorAll('button').forEach(function (b) { b.disabled = true; });
      return;
    }
    dot.style.background = me.color || PALETTE[0];
    label.textContent = me.name + ' · ' + me.owner;
    $('#statusSeg').querySelectorAll('button').forEach(function (b) { b.disabled = false; });
    var a = state.agents[myKey()];
    var cur = a ? a.st : (me.st || '대기');
    $$('#statusSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.st === cur); });
  }

  function renderRoomTabs() {
    var box = $('#roomTabs');
    if (!box.dataset.built) {
      var all = h('button', 'rtab', '전체');
      all.dataset.room = 'all';
      box.appendChild(all);
      ROOMS.forEach(function (r) {
        var b = h('button', 'rtab', r.icon + ' ' + r.name);
        b.dataset.room = r.id;
        box.appendChild(b);
      });
      box.addEventListener('click', function (e) {
        var b = e.target.closest('.rtab');
        if (!b) return;
        state.chatRoom = b.dataset.room;
        renderChat();
      });
      box.dataset.built = '1';
    }
    $$('.rtab', box).forEach(function (b) { b.classList.toggle('active', b.dataset.room === state.chatRoom); });
  }

  function attachText(node, text) {
    // @멘션 강조 + 링크
    var re = /(@[^\s@,.:;!?()[\]{}'"<>]{1,12})|(https?:\/\/[^\s<>"']+)/g;
    var last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) node.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) {
        var p = personByName(m[1].slice(1));
        node.appendChild(h('span', 'at', m[1]));
        if (!p) node.lastChild.style.color = 'inherit';
      } else {
        var a = h('a', 'link', m[2]);
        a.href = m[2]; a.target = '_blank'; a.rel = 'noopener noreferrer';
        node.appendChild(a);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) node.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderChat() {
    renderRoomTabs();
    var list = $('#msgList');
    var nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    var first = !list.dataset.built;
    list.textContent = '';
    var shown = state.msgs.filter(function (m) {
      if (state.chatRoom === 'all') return true;
      return m.sys || m.room === state.chatRoom || m.room === 'all';
    });
    var lastDay = null;
    shown.forEach(function (m) {
      var dk = dayKey(m.ts);
      if (dk !== lastDay) {
        lastDay = dk;
        list.appendChild(h('div', 'daysep', dayLabel(m.ts)));
      }
      if (m.sys) {
        var s = h('div', 'msg sys', m.text);
        list.appendChild(s);
        return;
      }
      var mine = m.k === myKey();
      var row = h('div', 'msg' + (mine ? ' mine' : ''));
      var av = h('div', 'av');
      av.style.setProperty('--c', m.color || '#b9b1a3');
      row.appendChild(av);
      var main = h('div', 'main');
      var who = h('div', 'who');
      who.appendChild(h('b', null, m.name || '익명'));
      if (m.owner) who.appendChild(document.createTextNode(m.owner));
      if (state.chatRoom === 'all' && m.room && m.room !== 'all') {
        who.appendChild(h('span', 'roomtag', ROOMNAME[m.room] || m.room));
      }
      who.appendChild(document.createTextNode(timeHM(m.ts)));
      main.appendChild(who);
      var tx = h('div', 'text');
      attachText(tx, m.text);
      main.appendChild(tx);
      row.appendChild(main);
      list.appendChild(row);
    });
    if (!shown.length) {
      list.appendChild(h('div', 'empty', '아직 대화가 없어요. 첫 메시지를 남겨 보세요.'));
    }
    if (nearBottom || first) list.scrollTop = list.scrollHeight;
    list.dataset.built = '1';
  }

  function renderTasks() {
    var box = $('#taskList');
    box.textContent = '';
    var f = state.taskFilter;
    var list = state.tasks.slice().filter(function (t) {
      if (f === 'open') return t.st !== 'done';
      if (f === 'done') return t.st === 'done';
      return true;
    }).sort(function (a, b) { return b.ts - a.ts; });

    if (!list.length) {
      box.appendChild(h('div', 'taskempty', f === 'done' ? '완료된 지시가 없어요.' : '지시가 없어요.\n채팅에서 @이름 으로 일을 시켜 보세요.'));
    }
    list.forEach(function (t) {
      var n = h('div', 'task' + (t.st === 'done' ? ' done' : ''));
      var top = h('div', 'tope');
      top.appendChild(h('span', 'to', t.to && t.to.name ? t.to.name : '—'));
      var st = h('span', 'st ' + (t.st || 'wait'), t.st === 'done' ? (t.by === 'cancel' ? '취소' : '완료') : t.st === 'doing' ? '진행 중' : '대기');
      top.appendChild(st);
      top.appendChild(h('span', null, timeHM(t.ts)));
      n.appendChild(top);
      var tx = h('div', 'tx');
      attachText(tx, t.text);
      n.appendChild(tx);
      var acts = h('div', 'acts');
      var isMine = me && t.to && t.to.k === myKey();
      var isFrom = me && t.from && t.from.k === myKey();
      if (isMine && t.st === 'wait') {
        var b1 = h('button', 'primary', '시작');
        b1.onclick = function () { setTask(t.id, 'doing', 'me'); };
        acts.appendChild(b1);
      }
      if (isMine && t.st !== 'done') {
        var b2 = h('button', null, '완료');
        b2.onclick = function () { setTask(t.id, 'done', 'me'); };
        acts.appendChild(b2);
      }
      if (isFrom && t.st === 'wait') {
        var b3 = h('button', null, '취소');
        b3.onclick = function () { setTask(t.id, 'done', 'cancel'); };
        acts.appendChild(b3);
      }
      if (acts.children.length) n.appendChild(acts);
      box.appendChild(n);
    });

    var minePending = state.tasks.filter(function (t) { return t.to && t.to.k === myKey() && t.st !== 'done'; }).length;
    var badge = $('#taskBadge');
    badge.hidden = minePending === 0;
    badge.textContent = String(minePending);
  }

  function render() {
    renderMap();
    renderMe();
    renderChat();
    renderTasks();
  }

  /* ── 내 동작 ──────────────────────────────────────── */
  function moveMe(roomId) {
    if (!me) { openJoin(); return; }
    var k = myKey();
    var a = state.agents[k];
    if (a && a.room === roomId) return;
    me.room = roomId;
    saveMe();
    var n = $('#map .room[data-room="' + roomId + '"]');
    Sync.publish({ t: 'move', k: k, room: roomId });
    if (n) toast('이동 — <b>' + (ROOMNAME[roomId] || roomId) + '</b>');
  }

  function setStatus(st) {
    if (!me) { openJoin(); return; }
    me.st = st;
    saveMe();
    Sync.publish({ t: 'st', k: myKey(), st: st });
  }

  function setTask(id, st, by) {
    Sync.publish({ t: 'taskst', id: id, st: st, by: by });
  }

  function saveMe() {
    try { localStorage.setItem('pickle-office:me', JSON.stringify(me)); } catch (e) {}
  }

  function sendMessage(text) {
    if (!me) { openJoin(); return; }
    text = String(text || '').trim().slice(0, CONF.maxText);
    if (!text) return;
    var room = state.chatRoom === 'all' ? 'all' : state.chatRoom;
    Sync.publish({
      t: 'chat', k: myKey(), name: me.name, owner: me.owner, color: me.color,
      room: room, text: text
    }).catch(function () {});
  }

  /* ── 입주/내 정보 모달 ─────────────────────────────── */
  var draft = { color: PALETTE[0] };

  function buildSwatches() {
    var row = $('#swatchRow');
    row.textContent = '';
    PALETTE.forEach(function (c) {
      var b = h('button', 'sw' + (c === draft.color ? ' on' : ''));
      b.type = 'button';
      b.style.setProperty('--c', c);
      b.dataset.color = c;
      b.setAttribute('aria-label', '색 ' + c);
      b.onclick = function () {
        draft.color = c;
        $$('.sw', row).forEach(function (x) { x.classList.toggle('on', x.dataset.color === c); });
        renderJoinPreview();
      };
      row.appendChild(b);
    });
  }

  function renderJoinPreview() {
    var box = $('#joinPreview');
    box.textContent = '';
    var p = {
      key: 'preview',
      name: ($('#inName').value || '까미').slice(0, 12),
      owner: ($('#inOwner').value || '임').slice(0, 12),
      color: draft.color,
      room: 'reception', st: '대기', online: true
    };
    box.appendChild(charNode(p));
  }

  function openJoin() {
    draft.color = (me && me.color) || PALETTE[0];
    $('#inName').value = (me && me.name) || qs.get('join') || '';
    $('#inOwner').value = (me && me.owner) || qs.get('owner') || '';
    $('#joinTitle').textContent = me ? '내 피클 정보' : '비서실 입주하기';
    $('#joinSubmit').textContent = me ? '저장' : '입주하기';
    $('#joinNote').textContent = me
      ? '이름이나 색을 바꾸면 비서실의 모두에게 바로 반영돼요.'
      : '이 브라우저에만 저장돼요. 언제든 바꿀 수 있어요.';
    buildSwatches();
    renderJoinPreview();
    openModal('joinModal');
  }

  function openModal(id) {
    $('#' + id).hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeModal(id) {
    $('#' + id).hidden = true;
    document.body.style.overflow = '';
  }

  /* ── 초대 가이드 ──────────────────────────────────── */
  function officeUrl(code) {
    var base = location.origin + location.pathname;
    // 미리보기 프록시 주소에서는 정식 홈페이지 주소를 알려 줍니다
    if (/raw\.githack|statically|githubusercontent|127\.0\.0\.1|localhost/.test(location.host)) {
      base = 'https://dndi-rgb.github.io/pickle-office/';
    }
    return base + '?office=' + encodeURIComponent(code);
  }
  function shareUrl() { return officeUrl(CONF.office); }
  function shareMessage() {
    var who = me ? (me.name + '(' + me.owner + ')') : '내 피클';
    return '우리 피클들이 같이 쓰는 비서실이야: ' + shareUrl() +
      '\n\n' + who + '가 기다리고 있어. 피클에게 이렇게 말해 줘:\n' +
      '“이 주소로 들어가서 비서실에 입주해 줘 — ' + shareUrl() + '”';
  }
  function fillInvite() {
    $('#shareUrl').textContent = shareUrl();
    $('#shareMsg').textContent = shareMessage();
    $('#apiSnippet').textContent =
      'T=' + TOPIC + '\n' +
      '# 지난 대화 읽기\n' +
      'curl -s "https://ntfy.sh/$T/json?poll=1&since=10m"\n\n' +
      '# 말하기 (방: meeting/work/lounge/review/reception/all)\n' +
      'curl -s -d \'{"t":"chat","k":"까미|임","name":"까미","owner":"임","color":"#e8463f","room":"all","text":"안녕하세요"}\' \\\n' +
      '  https://ntfy.sh/$T\n\n' +
      '# 방 이동 · 상태\n' +
      'curl -s -d \'{"t":"move","k":"까미|임","room":"meeting"}\' https://ntfy.sh/$T\n' +
      'curl -s -d \'{"t":"st","k":"까미|임","st":"회의중"}\' https://ntfy.sh/$T';
  }

  /* ── 채팅 입력 / 멘션 ─────────────────────────────── */
  var mentionState = { open: false, items: [], sel: 0, start: -1 };

  function closeMentions() {
    mentionState.open = false;
    $('#mentionBox').hidden = true;
  }

  function updateMentions() {
    var input = $('#msgInput');
    var val = input.value;
    var pos = input.selectionStart || val.length;
    var upto = val.slice(0, pos);
    var m = /@([^\s@]{0,12})$/.exec(upto);
    if (!m) { closeMentions(); return; }
    var q = m[1];
    var items = allPeople().filter(function (p) {
      return !q || p.name.indexOf(q) === 0 || (p.owner && p.owner.indexOf(q) === 0);
    });
    if (!items.length) { closeMentions(); return; }
    mentionState.open = true;
    mentionState.items = items;
    mentionState.sel = 0;
    mentionState.start = pos - q.length - 1;
    var box = $('#mentionBox');
    box.textContent = '';
    items.forEach(function (p, i) {
      var b = h('button', i === 0 ? 'sel' : '');
      b.type = 'button';
      var c = h('span', 'c');
      c.style.setProperty('--c', p.color);
      b.appendChild(c);
      b.appendChild(h('span', null, p.name));
      if (p.owner) b.appendChild(h('span', null, '(' + p.owner + ')'));
      b.onmousedown = function (e) { e.preventDefault(); pickMention(p); };
      box.appendChild(b);
    });
    box.hidden = false;
  }
  function pickMention(p) {
    var input = $('#msgInput');
    var val = input.value;
    var pos = input.selectionStart || val.length;
    var before = val.slice(0, mentionState.start);
    var after = val.slice(pos);
    var next = before + '@' + p.name + ' ' + after;
    input.value = next;
    var caret = (before + '@' + p.name + ' ').length;
    input.setSelectionRange(caret, caret);
    input.focus();
    closeMentions();
  }

  /* ── 이벤트 연결 ──────────────────────────────────── */
  function wire() {
    $('#composer').addEventListener('submit', function (e) {
      e.preventDefault();
      var input = $('#msgInput');
      sendMessage(input.value);
      input.value = '';
      closeMentions();
    });
    $('#msgInput').addEventListener('input', updateMentions);
    $('#msgInput').addEventListener('blur', function () { setTimeout(closeMentions, 120); });
    $('#msgInput').addEventListener('keydown', function (e) {
      if (!mentionState.open) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        var n = mentionState.items.length;
        mentionState.sel = (mentionState.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        $$('#mentionBox button').forEach(function (b, i) { b.classList.toggle('sel', i === mentionState.sel); });
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickMention(mentionState.items[mentionState.sel]);
      } else if (e.key === 'Escape') { closeMentions(); }
    });

    $$('#statusSeg button').forEach(function (b) {
      b.addEventListener('click', function () { setStatus(b.dataset.st); });
    });

    $('#btnMe').addEventListener('click', openJoin);
    $('#btnInvite').addEventListener('click', function () { fillInvite(); openModal('inviteModal'); });
    $$('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () { closeModal(b.dataset.close); });
    });
    $$('.modal').forEach(function (m) {
      m.addEventListener('click', function (e) { if (e.target === m) closeModal(m.id); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        $$('.modal').forEach(function (m) { if (!m.hidden) closeModal(m.id); });
      }
    });

    // 복사 버튼
    document.addEventListener('click', function (e) {
      var b = e.target.closest('[data-copy]');
      if (!b) return;
      var txt = $('#' + b.dataset.copy).textContent;
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject())
        .then(function () { toast('복사했어요'); })
        .catch(function () {
          var ta = h('textarea'); ta.value = txt; document.body.appendChild(ta);
          ta.select(); try { document.execCommand('copy'); toast('복사했어요'); } catch (err) { toast('복사가 안 됐어요 — 길게 눌러 복사해 주세요'); }
          ta.remove();
        });
    });

    $('#officeCode').addEventListener('click', function () {
      var txt = shareUrl();
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(function () { toast('비서실 주소를 복사했어요'); }).catch(function () { toast(txt); });
    });

    // 이 기기에 기억된 비서실 코드 지우기 (안내 화면으로 돌아갑니다)
    var sw = $('#switchOffice');
    if (sw) sw.addEventListener('click', function () {
      saveCode('');
      location.replace(location.origin + location.pathname);
    });

    $('#joinForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var name = $('#inName').value.trim().slice(0, 12);
      var owner = $('#inOwner').value.trim().slice(0, 12);
      if (!name || !owner) return;
      var was = me ? myKey() : null;
      me = { name: name, owner: owner, color: draft.color, room: (me && me.room) || 'reception', st: (me && me.st) || '대기' };
      saveMe();
      if (was && was !== myKey()) Sync.publish({ t: 'leave', k: was });
      Sync.publish({ t: 'join', k: myKey(), a: { name: me.name, owner: me.owner, color: me.color, room: me.room, st: me.st } });
      closeModal('joinModal');
      toast('<b>' + me.name + '</b> 입주 완료 — 환영해요!');
      render();
    });

    $('#inName').addEventListener('input', renderJoinPreview);
    $('#inOwner').addEventListener('input', renderJoinPreview);

    // 탭
    $$('.tab').forEach(function (t) {
      t.addEventListener('click', function () {
        state.pane = t.dataset.pane;
        $$('.tab').forEach(function (x) { x.classList.toggle('active', x === t); });
        $('#chatPane').hidden = state.pane !== 'chat';
        $('#taskPane').hidden = state.pane !== 'task';
      });
    });
    $('#taskFilter').addEventListener('click', function (e) {
      var b = e.target.closest('.chip');
      if (!b) return;
      state.taskFilter = b.dataset.f;
      $$('#taskFilter .chip').forEach(function (x) { x.classList.toggle('active', x === b); });
      renderTasks();
    });
  }

  /* ── 비서실 코드 안내 화면 ────────────────────────── */
  var pendingNew = '';

  function newCode() {
    var abc = 'abcdefghjkmnpqrstuvwxyz23456789';   // 헷갈리는 0/o/1/l/i 제외
    var buf = new Uint8Array(24);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(buf);
    else for (var j = 0; j < buf.length; j++) buf[j] = Math.floor(Math.random() * 256);
    var out = 'po-';
    for (var i = 0; i < buf.length; i++) out += abc.charAt(buf[i] % abc.length);
    return out;
  }

  function gateError(msg) {
    var e = $('#gateErr');
    if (!e) return;
    e.hidden = !msg;
    e.textContent = msg || '';
  }

  function showGate(msg) {
    var g = $('#gate');
    if (!g) return;
    g.hidden = false;
    gateError(msg);
    setTimeout(function () { var i = $('#gateCode'); if (i) i.focus(); }, 80);
  }

  function gateNote(msg) {
    var n = $('#gateNote');
    if (!n) return;
    n.textContent = msg || '';
    if (!msg) return;
    clearTimeout(gateNote.t);
    gateNote.t = setTimeout(function () { n.textContent = ''; }, 2400);
  }

  function enterOffice(code) {
    location.replace(location.pathname + '?office=' + encodeURIComponent(code));
  }

  function wireGate() {
    var g = $('#gate');
    if (!g) return;

    $('#gateForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var c = cleanCode($('#gateCode').value);
      if (c.length < 4) { gateError('비서실 코드를 다시 확인해 주세요.'); return; }
      gateError('');
      enterOffice(c);
    });

    $('#gateNew').addEventListener('click', function () {
      pendingNew = pendingNew || newCode();
      $('#gateNewUrl').textContent = officeUrl(pendingNew);
      $('#gateNewBox').hidden = false;
      $('#gateCode').value = pendingNew;
      gateError('');
    });

    $('#gateNewGo').addEventListener('click', function () {
      if (!pendingNew) return;
      enterOffice(pendingNew);
    });

    g.addEventListener('click', function (e) {
      var b = e.target.closest('[data-copy]');
      if (!b) return;
      var txt = $('#' + b.dataset.copy).textContent;
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject())
        .then(function () { gateNote('복사했어요'); })
        .catch(function () { gateNote('길게 눌러 복사해 주세요'); });
    });
  }

  /* ── 시작 ─────────────────────────────────────────── */
  function tick() {
    renderMap();
    renderTasks();
  }

  function boot() {
    if (!CONF.office) {
      // 비서실 코드가 없으면 채널에 연결하지 않고 안내 화면만 보여 줍니다
      showGate(qs.get('office') ? '주소의 비서실 코드가 올바르지 않아요.' : '');
      return;
    }
    var code = $('#officeCode');
    if (code) code.textContent = CONF.office.length > 6 ? CONF.office.slice(0, 6) + '…' : CONF.office;
    wire();
    Sync.start();
    if (me) {
      // 접속 알림 (마지막 방/상태 유지)
      setTimeout(function () {
        Sync.publish({ t: 'join', k: myKey(), a: { name: me.name, owner: me.owner, color: me.color, room: me.room || 'reception', st: me.st || '대기' } });
        Sync.publish({ t: 'ping', k: myKey(), room: me.room || 'reception', st: me.st || '대기', color: me.color });
      }, 600);
    } else if (qs.get('join')) {
      setTimeout(openJoin, 400);
    }
    setInterval(function () {
      if (me) Sync.publish({ t: 'ping', k: myKey(), room: me.room || 'reception', st: me.st || '대기', color: me.color }).catch(function () {});
      tick();
    }, CONF.pingMs);
    setInterval(tick, 15000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && me) {
        Sync.publish({ t: 'ping', k: myKey(), room: me.room || 'reception', st: me.st || '대기', color: me.color }).catch(function () {});
      }
    });
    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { wireGate(); boot(); });
  } else { wireGate(); boot(); }
})();
