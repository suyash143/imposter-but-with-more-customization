/* Imposter — browser client. Talks to server.py over Server-Sent Events + JSON POSTs. */
(() => {
  'use strict';

  const app = document.getElementById('app');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LS = {
    get: (k) => { try { return localStorage.getItem('imposter_' + k); } catch { return null; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem('imposter_' + k) : localStorage.setItem('imposter_' + k, v); } catch { /* private mode */ } },
  };
  const rid = () => {
    try { return crypto.randomUUID().replace(/-/g, ''); } catch { return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join(''); }
  };

  // ?host=KEY in the URL marks this browser as the host; strip it so it isn't shared by accident.
  const qs = new URLSearchParams(location.search);
  if (qs.get('host')) {
    LS.set('hostKey', qs.get('host'));
    qs.delete('host');
    history.replaceState(null, '', location.pathname + (qs.toString() ? '?' + qs : ''));
  }
  let pid = LS.get('pid') || rid();
  let token = LS.get('token') || rid();
  LS.set('pid', pid);
  LS.set('token', token);

  let S = null; // latest state from server
  const ui = { hostOpen: false, hostTab: 'game', reveal: false, live: false, kicked: false, joining: false, needName: false, err: '', gameId: null, offset: 0, guessOpen: false, rulesOpen: false, addWordOpen: false, lastPending: null };
  let es = null;

  // ───────────── networking ─────────────
  async function post(path, body) {
    try {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return await r.json();
    } catch {
      return { ok: false, error: 'Connection problem — check your internet and try again.' };
    }
  }

  async function join(name) {
    ui.joining = true;
    render();
    const r = await post('/api/join', { pid, token, name, hostKey: LS.get('hostKey') || undefined });
    ui.joining = false;
    if (!r.ok) {
      if (r.code === 'kicked') { ui.kicked = true; return render(); }
      if (r.code === 'badhost') { LS.set('hostKey', null); toast(r.error, true); return join(name); }
      if (r.code === 'rejoin') { pid = rid(); token = rid(); LS.set('pid', pid); LS.set('token', token); return join(name); }
      ui.err = r.error || 'Could not join.';
      ui.needName = true;
      S = null;
      return render();
    }
    LS.set('name', name);
    ui.err = '';
    ui.needName = false;
    setState(r.state);
    connect();
  }

  function rejoin() {
    const name = LS.get('name');
    if (name) join(name);
    else { ui.needName = true; S = null; render(); }
  }

  async function act(type, extra = {}) {
    const r = await post('/api/action', { pid, token, type, ...extra });
    if (!r.ok) {
      if (r.code === 'rejoin') { rejoin(); return r; }
      if (r.code === 'kicked') { ui.kicked = true; render(); return r; }
      toast(r.error || 'Something went wrong', true);
      return r;
    }
    if (r.message) toast(r.message);
    if (r.state) setState(r.state);
    return r;
  }

  function connect() {
    if (es) es.close();
    es = new EventSource(`/api/stream?pid=${encodeURIComponent(pid)}&token=${encodeURIComponent(token)}`);
    es.onmessage = (e) => { try { setState(JSON.parse(e.data)); } catch { /* ignore */ } };
    es.onopen = () => { ui.live = true; updateDot(); };
    es.onerror = () => { ui.live = false; updateDot(); };
    es.addEventListener('rejoin', () => { es.close(); es = null; rejoin(); });
    es.addEventListener('kicked', () => { es.close(); es = null; ui.kicked = true; render(); });
  }

  // Fallback polling if the live stream is down (e.g. phone was asleep).
  setInterval(async () => {
    if (ui.live || !S || ui.kicked) return;
    try {
      const r = await (await fetch(`/api/state?pid=${encodeURIComponent(pid)}&token=${encodeURIComponent(token)}`)).json();
      if (r.ok) setState(r.state);
      else if (r.code === 'rejoin') rejoin();
      else if (r.code === 'kicked') { ui.kicked = true; render(); }
    } catch { /* offline */ }
  }, 3000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S && !ui.kicked && (!es || es.readyState === 2)) connect();
  });

  function setState(s) {
    S = s;
    ui.offset = s.serverNow - Date.now();
    const gid = s.game ? s.game.id : null;
    if (gid !== ui.gameId) { ui.gameId = gid; ui.reveal = false; ui.guessOpen = false; }
    const pending = s.host ? s.host.pendingWords.length : 0;
    if (ui.lastPending != null && pending > ui.lastPending) toast(`📥 ${pending - ui.lastPending} new word${pending - ui.lastPending > 1 ? 's' : ''} to review`);
    ui.lastPending = s.host ? pending : null;
    render();
  }

  // ───────────── rendering ─────────────
  function render() {
    const active = document.activeElement;
    const aid = active && active.id && app.contains(active) ? active.id : null;
    const keep = {};
    app.querySelectorAll('[data-keep]').forEach((el) => { keep[el.id] = el.value; });
    let sel = null;
    if (aid && 'value' in active && active.type !== 'checkbox') {
      keep[aid] = active.value;
      try { sel = [active.selectionStart, active.selectionEnd]; } catch { /* not a text field */ }
    }
    const drawer = document.getElementById('drawerBody');
    const drawerScroll = drawer ? drawer.scrollTop : 0;

    app.innerHTML = view();

    for (const [id, v] of Object.entries(keep)) {
      const el = document.getElementById(id);
      if (el && el.type !== 'checkbox') el.value = v;
    }
    if (aid) {
      const el = document.getElementById(aid);
      if (el) {
        el.focus({ preventScroll: true });
        if (sel && el.setSelectionRange && sel[0] != null) { try { el.setSelectionRange(sel[0], sel[1]); } catch { /* ignore */ } }
      }
    }
    const d2 = document.getElementById('drawerBody');
    if (d2) d2.scrollTop = drawerScroll;
    tick();
  }

  function updateDot() {
    const d = document.getElementById('liveDot');
    if (d) { d.className = 'dot ' + (ui.live ? 'on' : 'off'); d.title = ui.live ? 'Connected' : 'Reconnecting…'; }
  }

  function view() {
    if (ui.kicked) {
      return `<div class="wrap"><section class="card center"><div class="big-emoji">🚪</div><h2>You were removed</h2><p class="muted">The host removed you from this room.</p></section></div>`;
    }
    if (!S) {
      if (ui.needName || !LS.get('name')) return joinView();
      return `<div class="center-msg">Connecting…</div>`;
    }
    const g = S.game;
    return header() + `<div class="wrap">${g ? gameView(g) : lobbyView()}</div>` + (S.me.isHost ? hostBar() + hostDrawer() : '');
  }

  function joinView() {
    const asHost = !!LS.get('hostKey');
    return `<div class="wrap join">
      <div class="logo">🕵️</div>
      <h1 class="title">IMPOSTER</h1>
      <p class="muted center">Everyone gets the secret word… except the imposter.</p>
      ${asHost ? '<div class="pill gold center-pill">👑 You are joining as the HOST</div>' : ''}
      <form class="card stack" data-form="join">
        <label for="joinName">Your name</label>
        <input id="joinName" data-keep maxlength="20" autocomplete="nickname" placeholder="e.g. Sam" value="${esc(LS.get('name') || '')}" autofocus>
        ${ui.err ? `<div class="error">${esc(ui.err)}</div>` : ''}
        <button class="btn primary big" ${ui.joining ? 'disabled' : ''}>${ui.joining ? 'Joining…' : 'Join game'}</button>
      </form>
    </div>`;
  }

  function header() {
    return `<header class="top">
      <div class="brand">🕵️ <b>IMPOSTER</b></div>
      <div class="top-right">
        <span id="liveDot" class="dot ${ui.live ? 'on' : 'off'}" title="${ui.live ? 'Connected' : 'Reconnecting…'}"></span>
        <button class="linkish" data-act="rename" title="Change name">${esc(S.me.name)}${S.me.isHost ? ' 👑' : ''}</button>
        ${S.me.isHost ? `<button class="btn sm gold" data-act="toggleHost">${ui.hostOpen ? 'Close panel' : '👑 Host panel'}${pendingN() ? ` <span class="count">${pendingN()}</span>` : ''}</button>` : ''}
      </div>
    </header>`;
  }

  // ───────────── lobby ─────────────
  function lobbyView() {
    const ps = S.players;
    let h = `<section class="card">
      <div class="row between"><h2>Lobby</h2><span class="pill">${ps.length} player${ps.length === 1 ? '' : 's'}</span></div>
      <div class="chips">${ps.map(chip).join('')}</div>
      ${S.me.isHost
        ? `<button class="btn primary big" data-act="start">▶ Start game</button><p class="muted small center">${settingsSummary()}</p>`
        : '<p class="muted center waiting">Waiting for the host to start the game…</p>'}
    </section>`;
    h += inviteCard();
    h += friendWordsCard();
    h += leaderboardCard();
    h += rulesCard();
    return h;
  }

  function chip(p) {
    return `<span class="chip ${p.connected ? '' : 'offline'}" title="${p.connected ? 'online' : 'offline'}">${p.isHost ? '👑 ' : ''}${esc(p.name)}${p.pid === S.me.pid ? ' <i>(you)</i>' : ''}</span>`;
  }

  function settingsSummary() {
    const s = S.settings;
    const n = S.players.filter((p) => p.connected && (s.hostPlays || !p.isHost)).length;
    const auto = Math.max(1, Math.floor(n / 6));
    const imp = s.imposterCount === 'auto' ? `${auto} imposter${auto > 1 ? 's' : ''} (auto)` : s.imposterCount === 'random' ? 'random # of imposters' : `${s.imposterCount} imposter${s.imposterCount === '1' ? '' : 's'}`;
    const src = { mix: 'all word sources', builtin: 'built-in words', custom: 'your custom words', friends: "friends' secret words" }[s.wordSource];
    return `${n} playing · ${imp} · ${src}${S.host && S.host.nextWord ? ' · <b>next word preset</b>' : ''}${s.hostPlays ? '' : ' · you moderate'}`;
  }

  function inviteCard() {
    const pub = S.host && S.host.publicUrl;
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    const link = pub || location.origin;
    if (S.me.isHost && !pub && local) {
      return `<section class="card"><h3>📨 Invite friends</h3>
        <p class="muted small">Open a new Terminal window and run:</p>
        <pre class="code">ngrok http ${S.host.port}</pre>
        <p class="muted small">The public link will show up right here when ngrok is running. Send friends that link — never your host link.</p></section>`;
    }
    return `<section class="card"><h3>📨 Invite link</h3>
      <div class="row"><input class="grow" readonly value="${esc(link)}" onclick="this.select()"><button class="btn" data-act="copy" data-text="${esc(link)}">Copy</button></div></section>`;
  }

  function friendWordsCard(inGame) {
    if (!S.settings.allowFriendWords) return '';
    const review = S.settings.reviewFriendWords;
    const blurb = review
      ? "Got a word only your group would get? Send it in — the host approves it before it can come up, and you'll never be the imposter on your own word."
      : "Add words only your group would get. Nobody sees them until one comes up — and you'll never be the imposter on your own word.";
    const body = `<p class="muted small">${blurb} Pool: <b>${S.friendCount}</b> word${S.friendCount === 1 ? '' : 's'}.</p>
      <form class="stack" data-form="submitWord">
        <input id="fwWord" data-keep maxlength="40" placeholder="Word (e.g. Kubernetes)" autocomplete="off">
        <input id="fwHint" data-keep maxlength="80" placeholder="Optional hint for the imposter" autocomplete="off">
        <button class="btn">${review ? 'Send to host' : 'Add to pool'}</button>
      </form>
      ${S.myWords.length ? `<p class="muted tiny mt">Your words:</p><div class="chips">${S.myWords.map((w) => `<span class="chip ${w.status}" title="${w.status === 'pending' ? 'Waiting for host review' : 'In the pool'}">${w.status === 'pending' ? '⏳' : '✅'} ${esc(w.word)} <button class="x" data-act="removeMyWord" data-id="${w.id}" title="Remove">×</button></span>`).join('')}</div>` : ''}`;
    if (inGame) {
      return `<details class="card" data-toggle="addWordOpen" ${ui.addWordOpen ? 'open' : ''}><summary>🤫 Add a word for future games</summary>${body}</details>`;
    }
    return `<section class="card"><h3>🤫 Add a word to the pool</h3>${body}</section>`;
  }

  function leaderboardCard() {
    if (!S.leaderboard.length) return '';
    return `<section class="card"><h3>🏆 Leaderboard</h3>
      <table class="board"><thead><tr><th>#</th><th>Player</th><th>Pts</th><th>Wins</th></tr></thead><tbody>
      ${S.leaderboard.map((s, i) => `<tr class="${s.name.toLowerCase() === S.me.name.toLowerCase() ? 'me' : ''}"><td>${i + 1}</td><td>${esc(s.name)}</td><td><b>${s.points}</b></td><td class="muted">${s.wins}/${s.games}</td></tr>`).join('')}
      </tbody></table>
      <p class="muted tiny">Civilian win +1 · Imposter win +2 · Guessing the word +1</p></section>`;
  }

  function rulesCard() {
    return `<details class="card rules" data-toggle="rulesOpen" ${ui.rulesOpen ? 'open' : ''}><summary>📖 How to play</summary>
      <ol>
        <li>Everyone gets the same <b>secret word</b> — except the <b>imposter(s)</b>, who only know they're the imposter (maybe with a category or hint).</li>
        <li>Take turns giving <b>one clue</b> about the word. Too obvious and the imposter learns it; too vague and you look suspicious.</li>
        <li>Discuss, then <b>vote</b> for who you think the imposter is. Most votes is out and their role is revealed.</li>
        <li>Civilians win when every imposter is caught. Imposters win if they survive until they equal the civilians — or if they <b>guess the secret word</b>.</li>
      </ol></details>`;
  }

  // ───────────── game ─────────────
  const partOf = (g, id) => g.participants.find((p) => p.pid === id) || { pid: id, name: 'Someone', alive: false };
  const nameOf = (g, id) => partOf(g, id).name;

  function gameView(g) {
    const me = g.me;
    let h = '';
    if (!me.inGame) {
      h += g.godView
        ? `<div class="banner gold">🎬 You're moderating. Secret word: <b>${esc(g.word)}</b>${g.category ? ` (${esc(g.category)})` : ''} · Imposter${g.participants.filter((p) => p.imposter).length > 1 ? 's' : ''}: <b>${g.participants.filter((p) => p.imposter).map((p) => esc(p.name)).join(', ')}</b></div>`
        : `<div class="banner">👀 You're spectating this game — you'll be in the next one.</div>`;
    } else if (!me.alive && g.phase !== 'over') {
      h += `<div class="banner red">💀 You're out of this game — keep watching!</div>`;
    }
    if (g.phase !== 'over') h += statusBar(g);
    if (me.inGame && !['reveal', 'over'].includes(g.phase)) h += roleCard(g, false);

    switch (g.phase) {
      case 'reveal': h += revealView(g); break;
      case 'clues': h += cluesView(g); break;
      case 'discussion': h += discussionView(g); break;
      case 'voting': h += votingView(g); break;
      case 'guess': h += guessView(g); break;
      case 'results': h += resultsView(g); break;
      case 'over': h += overView(g); break;
    }
    if (g.phase !== 'over') {
      h += imposterGuessBox(g);
      if (g.phase !== 'clues') h += cluesBoard(g);
      h += playersCard(g);
      h += logCard(g);
    }
    h += friendWordsCard(true);
    return h;
  }

  function statusBar(g) {
    const alive = g.participants.filter((p) => p.alive).length;
    const caught = g.participants.filter((p) => p.imposter === true && !p.alive).length;
    const impLeft = g.imposterCount != null ? g.imposterCount - caught : null;
    const phaseName = { reveal: 'Check your role', clues: 'Clues', discussion: 'Discussion', voting: 'Voting', guess: 'Last chance', results: 'Results' }[g.phase] || '';
    return `<div class="status">
      <span class="pill">Round ${g.round}</span>
      <span class="pill">${phaseName}</span>
      <span class="pill">👥 ${alive} left</span>
      ${impLeft != null ? `<span class="pill red">🕵️ ${impLeft} imposter${impLeft === 1 ? '' : 's'} hiding</span>` : ''}
    </div>`;
  }

  function roleCard(g, big) {
    const me = g.me;
    const shown = ui.reveal;
    let inner;
    if (!shown) {
      inner = `<div class="role-hidden"><div class="lock">🔒</div><div><b>Tap to ${big ? 'reveal' : 'peek at'} your role</b></div><div class="muted small">Make sure nobody is looking at your screen!</div></div>`;
    } else if (me.imposter) {
      inner = `<div class="role-title">🕵️ You are the IMPOSTER</div>
        ${me.category ? `<div class="role-sub">Category: <b>${esc(me.category)}</b></div>` : ''}
        ${me.hint ? `<div class="role-sub">Hint: <b>${esc(me.hint)}</b></div>` : ''}
        ${me.fellows.length ? `<div class="role-sub">Fellow imposter${me.fellows.length > 1 ? 's' : ''}: <b>${me.fellows.map(esc).join(', ')}</b></div>` : ''}
        <div class="muted small">Blend in. Work out the word from everyone's clues.</div>`;
    } else {
      inner = `<div class="role-label">The secret word is</div><div class="role-word">${esc(me.word)}</div>
        ${me.category ? `<div class="role-sub">Category: ${esc(me.category)}</div>` : ''}
        <div class="muted small">Prove you know it — without giving it away.</div>`;
    }
    return `<div class="role-card ${big ? 'big' : ''} ${shown ? (me.imposter ? 'imp' : 'civ') : 'hidden'}" data-act="toggleReveal" role="button" tabindex="0">${inner}${shown ? '<div class="muted tiny">tap to hide</div>' : ''}</div>`;
  }

  function revealView(g) {
    const ready = g.participants.filter((p) => p.ready).length;
    const total = g.participants.length;
    if (!g.me.inGame) return `<section class="card center"><h2>Players are checking their roles…</h2><p class="muted">${ready}/${total} ready</p></section>`;
    const meReady = partOf(g, S.me.pid).ready;
    return roleCard(g, true) + (meReady
      ? `<p class="center muted">✓ Ready — waiting for others (${ready}/${total})</p>`
      : `<button class="btn primary big" data-act="ready">I've seen it — I'm ready</button><p class="center muted small">${ready}/${total} ready</p>`);
  }

  function cluesView(g) {
    const mine = g.currentTurn === S.me.pid;
    let h = `<section class="card ${mine ? 'my-turn' : ''}">
      <div class="row between"><h3>${g.clueRounds > 1 ? `Clue round ${g.clueRound}/${g.clueRounds}` : 'Clue round'}</h3>${timer(g.turnEndsAt)}</div>`;
    if (mine) {
      h += `<p class="turn-now">🎤 <b>It's your turn!</b></p>`;
      h += g.clueMode === 'typed'
        ? `<form class="row" data-form="clue"><input id="clueText" class="grow" data-keep maxlength="40" placeholder="Your clue (one word is best)" autocomplete="off" autofocus><button class="btn primary">Send</button></form>`
        : `<p class="muted">Say your clue out loud, then tap done.</p><button class="btn primary big" data-act="clueDone">I'm done ✓</button>`;
    } else if (g.currentTurn) {
      h += `<p class="turn-now">🎤 <b>${esc(nameOf(g, g.currentTurn))}</b> is giving a clue…</p>`;
    }
    const given = new Map(g.clues.filter((c) => c.round === g.round && c.clueRound === g.clueRound).map((c) => [c.pid, c]));
    h += `<ol class="turns">${g.turnOrder.map((id) => {
      const p = partOf(g, id);
      const c = given.get(id);
      const cls = id === g.currentTurn ? 'now' : c ? 'done' : !p.alive ? 'out' : '';
      const clue = c ? (c.skipped ? '<i class="muted">skipped</i>' : c.text ? esc(c.text) : '<i class="muted">said out loud</i>') : id === g.currentTurn ? '<span class="typing">…</span>' : '';
      return `<li class="${cls}"><span class="tname">${esc(p.name)}${id === S.me.pid ? ' (you)' : ''}</span><span class="tclue">${clue}</span></li>`;
    }).join('')}</ol>`;
    h += '</section>';
    const earlier = g.clues.filter((c) => !(c.round === g.round && c.clueRound === g.clueRound));
    if (earlier.length) h += cluesBoard(g, 'Earlier clues', earlier);
    return h;
  }

  function discussionView(g) {
    const alive = g.participants.filter((p) => p.alive);
    const readyN = alive.filter((p) => p.voteReady).length;
    const myReady = partOf(g, S.me.pid).voteReady;
    const canVote = g.me.inGame && g.me.alive;
    return `<section class="card center">
      <h2>🗣️ Discussion time</h2>
      <p class="muted">Talk it out — whose clue felt off? Voting starts when everyone's ready (or the host starts it).</p>
      ${canVote ? `<button class="btn ${myReady ? 'ghost' : 'primary'} big" data-act="voteReady">${myReady ? '✓ Ready (tap to undo)' : "I'm ready to vote"}</button>` : ''}
      <p class="muted small">${readyN}/${alive.length} ready to vote</p>
    </section>`;
  }

  function votingView(g) {
    const alive = g.participants.filter((p) => p.alive);
    const voted = alive.filter((p) => p.voted).length;
    const canVote = g.me.inGame && g.me.alive;
    let h = `<section class="card"><div class="row between"><h2>🗳️ Who's the imposter?</h2>${timer(g.voteEndsAt)}</div>
      <p class="muted small">${voted}/${alive.length} voted${canVote ? ' · you can change your vote until voting closes' : ''}</p>`;
    if (canVote) {
      h += `<div class="vote-grid">${alive.filter((p) => p.pid !== S.me.pid).map((p) => `<button class="vote-btn ${g.myVote === p.pid ? 'sel' : ''}" data-act="vote" data-target="${p.pid}">${esc(p.name)}${p.voted ? '<span class="tick" title="has voted">✓</span>' : ''}</button>`).join('')}</div>
        <button class="btn ghost full ${g.myVote === 'skip' ? 'sel' : ''}" data-act="vote" data-target="skip">🤷 Skip vote</button>`;
    } else {
      h += `<div class="chips">${alive.map((p) => `<span class="chip">${esc(p.name)} ${p.voted ? '✓' : '…'}</span>`).join('')}</div>`;
    }
    return h + '</section>';
  }

  function guessView(g) {
    const r = g.results[g.results.length - 1];
    if (g.guessPid === S.me.pid) {
      return `<section class="card imp-card center"><h2>😱 You were caught!</h2>
        <p>One last chance: guess the secret word to steal the win.</p>${timer(g.guessEndsAt)}
        <form class="row" data-form="guess"><input id="lastGuess" class="grow" data-keep placeholder="The secret word is…" autocomplete="off" autofocus><button class="btn primary">Guess</button></form></section>`;
    }
    return `<section class="card center"><h2>🎯 ${esc(nameOf(g, g.guessPid))} was an IMPOSTER!</h2>
      <p>They get one last chance to guess the secret word…</p>${timer(g.guessEndsAt)}</section>` + (r ? resultCard(g, r, true) : '');
  }

  function resultsView(g) {
    const r = g.results[g.results.length - 1];
    let h = '';
    const lastGuess = g.guesses[g.guesses.length - 1];
    if (r && r.wasImposter && lastGuess && lastGuess.pid === r.eliminated && !lastGuess.correct) {
      h += `<div class="banner">${esc(nameOf(g, r.eliminated))} ${lastGuess.timeout ? "ran out of time to guess" : `guessed “${esc(lastGuess.text)}” — wrong!`} The game goes on…</div>`;
    }
    h += r ? resultCard(g, r) : '<section class="card center"><h2>Next round coming up</h2></section>';
    if (!S.me.isHost) h += '<p class="center muted">Waiting for the host to start the next round…</p>';
    return h;
  }

  function resultCard(g, r, compact) {
    let head;
    if (r.eliminated) {
      const n = esc(nameOf(g, r.eliminated));
      head = compact ? '' : r.wasImposter ? `<div class="big-emoji">🎯</div><h2>${n} was an IMPOSTER!</h2>` : `<div class="big-emoji">😬</div><h2>${n} was innocent.</h2>`;
    } else {
      head = `<div class="big-emoji">🤝</div><h2>${esc(r.reason)}</h2>`;
    }
    const total = Object.values(r.votes).length || 1;
    const rows = Object.entries(r.tally).sort((a, b) => b[1] - a[1]).map(([id, n]) => {
      const voters = Object.entries(r.votes).filter(([, t]) => t === id).map(([v]) => esc(nameOf(g, v)));
      return `<div class="tally"><div class="row between"><span>${esc(nameOf(g, id))}</span><b>${n}</b></div><div class="bar"><span style="width:${Math.round((n / total) * 100)}%"></span></div><div class="muted tiny">${voters.join(', ')}</div></div>`;
    });
    if (r.skips) {
      const voters = Object.entries(r.votes).filter(([, t]) => t === 'skip').map(([v]) => esc(nameOf(g, v)));
      rows.push(`<div class="tally"><div class="row between"><span class="muted">Skipped</span><b>${r.skips}</b></div><div class="bar skip"><span style="width:${Math.round((r.skips / total) * 100)}%"></span></div><div class="muted tiny">${voters.join(', ')}</div></div>`);
    }
    return `<section class="card ${compact ? '' : 'center'}">${head}<h3 class="left">Votes</h3>${rows.join('') || '<p class="muted">No votes were cast.</p>'}</section>`;
  }

  function overView(g) {
    const imps = g.participants.filter((p) => p.imposter);
    const mine = (g.scoreLog || []).find((s) => s.pid === S.me.pid);
    const title = g.winner === 'civilians' ? 'Civilians win!' : g.winner === 'imposters' ? 'Imposters win!' : 'Game over';
    const emoji = g.winner === 'civilians' ? '🎉' : g.winner === 'imposters' ? '🕵️' : '🛑';
    const src = { friends: " · a friend's secret word", custom: ' · custom word', host: ' · picked by the host' }[g.source] || '';
    let h = `<section class="card center over ${g.winner || ''}">
      <div class="big-emoji">${emoji}</div><h1>${title}</h1><p>${esc(g.winReason)}</p>
      <div class="reveal-word"><div class="muted small">The secret word was</div><div class="role-word">${esc(g.word)}</div><div class="muted small">${esc(g.category)}${src}</div></div>
      <p>🕵️ Imposter${imps.length > 1 ? 's' : ''}: <b>${imps.map((p) => esc(p.name)).join(', ')}</b></p>
      ${mine ? `<p class="${mine.win ? 'win' : 'lose'}">${mine.win ? `You won! +${mine.pts} point${mine.pts === 1 ? '' : 's'}` : 'You lost this one.'}</p>` : ''}
      ${!S.me.isHost ? '<p class="muted small">Waiting for the host to start another game…</p>' : ''}
    </section>`;
    if (g.guesses.length) {
      h += `<section class="card"><h3>🎯 Guesses at the word</h3>${g.guesses.map((x, i) => `<div class="row between guess-row"><span><b>${esc(nameOf(g, x.pid))}</b>: ${x.text ? `“${esc(x.text)}”` : '<i class="muted">ran out of time</i>'} ${x.correct ? '✅' : '❌'}${x.acceptedByHost ? ' <span class="muted tiny">(accepted by host)</span>' : ''}</span>${S.me.isHost && !x.correct && x.text ? `<button class="btn sm" data-act="acceptGuess" data-index="${i}" data-confirm="Count “${esc(x.text)}” as correct? Imposters will win.">Accept</button>` : ''}</div>`).join('')}</section>`;
    }
    g.results.forEach((r) => { h += `<details class="card"><summary>Round ${r.round} vote ${r.eliminated ? `— ${esc(nameOf(g, r.eliminated))} out` : '— nobody out'}</summary>${resultCard(g, r, true)}</details>`; });
    h += cluesBoard(g);
    h += leaderboardCard();
    return h;
  }

  function roleTag(p) {
    if (p.imposter === true) return ' <span class="badge imp">IMPOSTER</span>';
    if (p.imposter === false && (p.out || (S.game && S.game.phase === 'over'))) return ' <span class="badge civ">civilian</span>';
    return '';
  }

  function cluesBoard(g, title = 'All clues', clues = g.clues) {
    if (!clues.length) return '';
    const by = new Map();
    clues.forEach((c) => { if (!by.has(c.pid)) by.set(c.pid, []); by.get(c.pid).push(c); });
    const rows = g.participants.filter((p) => by.has(p.pid)).map((p) => `<div class="clue-row ${p.alive ? '' : 'out'}">
      <span class="cname">${p.alive ? '' : '💀 '}${esc(p.name)}${roleTag(p)}</span>
      <span class="ctags">${by.get(p.pid).map((c) => `<span class="tag ${c.skipped ? 'muted' : ''}" title="Round ${c.round}">${c.skipped ? '—' : c.text ? esc(c.text) : '🗣️'}</span>`).join('')}</span></div>`);
    return `<section class="card"><h3>📝 ${title}</h3>${rows.join('')}</section>`;
  }

  function playersCard(g) {
    return `<section class="card"><h3>👥 Players</h3><div class="chips">${g.participants.map((p) => `<span class="chip ${p.alive ? '' : 'dead'} ${p.connected ? '' : 'offline'}">${p.alive ? '' : '💀 '}${esc(p.name)}${roleTag(p)}</span>`).join('')}</div></section>`;
  }

  function logCard(g) {
    if (!g.log.length) return '';
    return `<details class="card"><summary>📜 Game log</summary><ul class="log">${g.log.slice().reverse().map((l) => `<li>${esc(l.text)}</li>`).join('')}</ul></details>`;
  }

  function imposterGuessBox(g) {
    const me = g.me;
    if (!me.inGame || !me.alive || !me.imposter || !g.allowImposterGuess || !['clues', 'discussion', 'voting'].includes(g.phase)) return '';
    return `<details class="card imp-card" data-toggle="guessOpen" ${ui.guessOpen ? 'open' : ''}><summary>🎯 Think you know the word? Guess it</summary>
      <p class="muted small">Right = imposters win instantly. Wrong = you're exposed and out.</p>
      <form class="row" data-form="guess"><input id="impGuess" class="grow" data-keep placeholder="Your guess" autocomplete="off"><button class="btn danger">Guess</button></form></details>`;
  }

  function timer(ends) {
    return ends ? `<span class="timer" data-ends="${ends}">--</span>` : '';
  }

  function tick() {
    const now = Date.now() + ui.offset;
    document.querySelectorAll('[data-ends]').forEach((el) => {
      const left = Math.max(0, Math.ceil((+el.dataset.ends - now) / 1000));
      el.textContent = `⏱ ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      el.classList.toggle('urgent', left <= 10);
    });
  }
  setInterval(tick, 250);

  // ───────────── host UI ─────────────
  function hostControls() {
    const g = S.game;
    const b = (a, label, cls = '', confirmMsg = '') => `<button class="btn ${cls}" data-act="${a}" ${confirmMsg ? `data-confirm="${esc(confirmMsg)}"` : ''}>${label}</button>`;
    const end = b('endGame', 'End game', 'ghost danger', 'End this game for everyone?');
    if (!g) return b('start', '▶ Start game', 'primary');
    switch (g.phase) {
      case 'reveal': return b('startClues', '▶ Start clues now', 'primary') + end;
      case 'clues': return b('skipTurn', '⏭ Skip turn') + b('startVote', '🗳️ Vote now') + end;
      case 'discussion': return b('startVote', '🗳️ Start voting', 'primary') + end;
      case 'voting': return b('closeVote', 'Close voting', 'primary') + end;
      case 'guess': return end;
      case 'results': {
        const r = g.results[g.results.length - 1];
        return b('nextRound', '▶ Next round', 'primary') + (r && !r.eliminated ? b('startVote', '🔁 Revote') : '') + end;
      }
      case 'over': return b('start', '▶ Play again', 'primary') + b('lobby', 'Back to lobby');
      default: return '';
    }
  }

  const pendingN = () => (S && S.host ? S.host.pendingWords.length : 0);

  function hostBar() {
    const n = pendingN();
    return `<div class="hostbar"><span class="hb-label">👑</span>${hostControls()}${n ? `<button class="btn gold" data-act="openReview">📥 ${n} to review</button>` : ''}</div>`;
  }

  function hostDrawer() {
    if (!ui.hostOpen) return '';
    const tabs = [['game', 'Game'], ['settings', 'Settings'], ['words', `Words${pendingN() ? ` <span class="count">${pendingN()}</span>` : ''}`], ['players', 'Players']];
    const body = { game: hostGameTab, settings: hostSettingsTab, words: hostWordsTab, players: hostPlayersTab }[ui.hostTab]();
    return `<div class="backdrop" data-act="toggleHost"></div>
      <aside class="drawer">
        <div class="drawer-head"><h2>👑 Host panel</h2><button class="btn sm ghost" data-act="toggleHost">✕</button></div>
        <nav class="tabs">${tabs.map(([k, l]) => `<button class="${ui.hostTab === k ? 'on' : ''}" data-act="hostTab" data-tab="${k}">${l}</button>`).join('')}</nav>
        <div class="drawer-body" id="drawerBody">${body}</div>
      </aside>`;
  }

  function hostGameTab() {
    const g = S.game;
    let h = inviteCard();
    h += `<section class="card"><h3>Controls</h3><div class="btn-wrap">${hostControls()}</div>`;
    if (g && g.godView) {
      h += `<p class="small">🎬 Moderator view — word: <b>${esc(g.word)}</b>, imposters: <b>${g.participants.filter((p) => p.imposter).map((p) => esc(p.name)).join(', ')}</b></p>`;
    } else if (g && g.phase !== 'over') {
      h += `<p class="muted small">You're playing, so the word and imposters stay hidden from you too. Turn off “I play too” in Settings to moderate instead.</p>`;
    }
    h += `</section>`;
    if (S.host.nextWord) {
      h += `<section class="card"><p>Next game's word is preset to <b>${esc(S.host.nextWord.word)}</b>. <button class="btn sm ghost" data-act="clearNextWord">Clear</button></p></section>`;
    }
    h += `<section class="card small muted">Tip: players who refresh or lose connection rejoin automatically with the same role. Phone asleep? They just reopen the link.</section>`;
    return h;
  }

  function hostSettingsTab() {
    const s = S.settings;
    const chk = (k, label) => `<label class="check"><input type="checkbox" id="set_${k}" data-setting="${k}" ${s[k] ? 'checked' : ''}><span>${label}</span></label>`;
    const sel = (k, label, opts) => `<label class="field"><span>${label}</span><select id="set_${k}" data-setting="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(s[k]) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
    const num = (k, label, min, max) => `<label class="field"><span>${label}</span><input type="number" id="set_${k}" data-setting="${k}" min="${min}" max="${max}" value="${s[k]}" inputmode="numeric"></label>`;
    return `<section class="card stack">
        <h3>Imposters</h3>
        ${sel('imposterCount', 'How many imposters', [['auto', 'Auto (1 per 6 players)'], ['random', 'Random (1 to auto+1)'], ['1', '1'], ['2', '2'], ['3', '3'], ['4', '4'], ['5', '5'], ['6', '6']])}
        ${chk('revealImposterCount', 'Tell everyone how many imposters there are')}
        ${chk('impostersKnowEachOther', 'Imposters know each other')}
        ${chk('showCategoryToImposter', 'Show the category to imposters')}
        ${chk('showHintToImposter', 'Show the word hint to imposters (words with hints)')}
        ${chk('imposterNeverFirst', 'Imposter never gives the first clue')}
        ${chk('allowImposterGuess', 'Imposters can guess the word anytime (wrong = out)')}
        ${chk('lastChanceGuess', 'Voted-out imposter gets one last guess')}
      </section>
      <section class="card stack">
        <h3>Rounds</h3>
        ${sel('clueMode', 'Clues are…', [['typed', 'Typed into the app'], ['verbal', 'Said out loud (player taps Done)']])}
        ${num('clueTimer', 'Seconds per clue (0 = no limit)', 0, 300)}
        ${num('clueRounds', 'Clue rounds before voting', 1, 5)}
        ${num('voteTimer', 'Seconds to vote (0 = no limit)', 0, 600)}
      </section>
      <section class="card stack">
        <h3>Room</h3>
        ${chk('hostPlays', 'I play too (off = I moderate and see everything)')}
        ${chk('allowFriendWords', 'Players can add words to the pool (any time, even mid-game)')}
        ${chk('reviewFriendWords', 'I review player words before they can come up')}
        ${chk('locked', '🔒 Lock the room (no new players can join)')}
        <p class="muted tiny">Changes take effect from the next turn or game.</p>
      </section>`;
  }

  function hostWordsTab() {
    const s = S.settings;
    const H = S.host;
    const groups = {};
    H.customWords.forEach((w) => { (groups[w.category] = groups[w.category] || []).push(w); });
    const cats = Object.keys(groups);
    const enabled = new Set(s.enabledCategories);
    const pend = H.pendingWords;
    const review = `<section class="card stack ${pend.length ? 'review' : ''}">
        <div class="row between"><h3>📥 Words to review (${pend.length})</h3>
        ${pend.length > 1 ? `<span><button class="btn sm" data-act="approveAll">Approve all</button> <button class="btn sm ghost danger" data-act="rejectAll" data-confirm="Reject all ${pend.length} waiting words?">Reject all</button></span>` : ''}</div>
        ${pend.length ? pend.map((w) => `<div class="row between review-row"><span><b>${esc(w.word)}</b>${w.hint ? ` <span class="muted small">— ${esc(w.hint)}</span>` : ''}<br><span class="muted tiny">from ${esc(w.byName)}</span></span>
          <span class="row"><button class="btn sm primary" data-act="approve" data-id="${w.id}" title="Keep">✓</button><button class="btn sm ghost danger" data-act="reject" data-id="${w.id}" title="Reject">✕</button></span></div>`).join('')
        : `<p class="muted small">${s.reviewFriendWords ? 'Nothing waiting. Words players send (even mid-game) show up here — only the ones you approve can come up in a game.' : 'Review is off, so player words go straight into the pool. Turn it on in Settings.'}</p>`}
      </section>`;
    return review + `<section class="card stack">
        <h3>Where words come from</h3>
        <label class="field"><span>Word source</span><select id="set_wordSource" data-setting="wordSource">
          ${[['mix', 'Mix everything (built-in + custom + friends)'], ['custom', 'Only my custom words'], ['friends', "Only friends' secret words"], ['builtin', 'Only built-in categories']].map(([v, l]) => `<option value="${v}" ${s.wordSource === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select></label>
        <p class="muted tiny">${H.usedCount} word${H.usedCount === 1 ? '' : 's'} used so far won't repeat. <button class="linkish" data-act="resetUsed">Reset</button></p>
      </section>

      <section class="card stack">
        <h3>✍️ Add custom words</h3>
        <form class="stack" data-form="addWords">
          <input id="cwCat" data-keep maxlength="30" placeholder="Category (e.g. Office, Goa Trip)" list="cwCats" autocomplete="off">
          <datalist id="cwCats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
          <textarea id="cwText" data-keep rows="5" placeholder="One word per line.&#10;Add a hint for the imposter with |&#10;Biryani | a rice dish&#10;Standup Meeting"></textarea>
          <button class="btn primary">Add words</button>
        </form>
        ${cats.length ? cats.map((c) => `<div class="word-group"><div class="row between"><b>${esc(c)}</b><span class="muted tiny">${groups[c].length} · <button class="linkish" data-act="clearCustom" data-cat="${esc(c)}" data-confirm="Delete all words in “${esc(c)}”?">delete all</button></span></div>
          <div class="chips">${groups[c].map((w) => `<span class="chip" title="${esc(w.hint || '')}">${esc(w.word)}${w.hint ? ' 💡' : ''} <button class="x" data-act="removeWord" data-id="${w.id}">×</button></span>`).join('')}</div></div>`).join('') : '<p class="muted small">No custom words yet.</p>'}
      </section>

      <section class="card stack">
        <h3>🎯 Pick the exact word for the next game</h3>
        ${H.nextWord ? `<p>Preset: <b>${esc(H.nextWord.word)}</b> <button class="btn sm ghost" data-act="clearNextWord">Clear</button></p>` : ''}
        <form class="stack" data-form="setNextWord">
          <input id="nwWord" data-keep maxlength="40" placeholder="Word" autocomplete="off">
          <div class="row"><input id="nwCat" class="grow" data-keep maxlength="30" placeholder="Category (optional)" autocomplete="off"><input id="nwHint" class="grow" data-keep maxlength="80" placeholder="Hint (optional)" autocomplete="off"></div>
          <button class="btn">Use this word next</button>
        </form>
        ${s.hostPlays ? '<p class="muted tiny">You\'ll know this word, so you\'ll never be the imposter in that game.</p>' : ''}
      </section>

      <section class="card stack">
        <h3>🤝 Approved friends' words (${H.friendCount})</h3>
        <p class="muted small">Each is used once.${H.friendContributors.length ? ` From ${H.friendContributors.map(esc).join(', ')}.` : ''} You're never the imposter on a word you've seen.</p>
        ${H.friendWords.length ? `<div class="chips">${H.friendWords.map((w) => `<span class="chip" title="${esc(w.hint || '')} — from ${esc(w.byName)}">${w.word ? esc(w.word) : '🔒 hidden'}${w.hint ? ' 💡' : ''} <button class="x" data-act="removeFriendWord" data-id="${w.id}">×</button></span>`).join('')}</div>` : ''}
        ${H.friendCount ? '<button class="btn sm ghost danger" data-act="clearFriends" data-confirm="Delete all approved friend words?">Clear pool</button>' : ''}
      </section>

      <section class="card stack">
        <div class="row between"><h3>📚 Built-in categories</h3><span><button class="linkish" data-act="catsAll">all</button> · <button class="linkish" data-act="catsNone">none</button></span></div>
        <div class="cat-grid">${H.categories.map((c) => `<label class="check"><input type="checkbox" class="cat-chk" data-cat="${esc(c.name)}" ${enabled.has(c.name) ? 'checked' : ''}><span>${esc(c.name)} <i class="muted">${c.count}</i></span></label>`).join('')}</div>
      </section>`;
  }

  function hostPlayersTab() {
    return `<section class="card">
        <h3>Players (${S.players.length})</h3>
        ${S.players.map((p) => `<div class="row between prow"><span><span class="dot ${p.connected ? 'on' : 'off'}"></span> ${p.isHost ? '👑 ' : ''}${esc(p.name)} <span class="muted tiny">${p.points} pts</span></span>
          ${p.pid !== S.me.pid ? `<button class="btn sm ghost danger" data-act="kick" data-target="${p.pid}" data-confirm="Remove ${esc(p.name)} from the room?">Kick</button>` : ''}</div>`).join('')}
        <label class="check mt"><input type="checkbox" data-setting="locked" ${S.settings.locked ? 'checked' : ''}><span>🔒 Lock the room (no new players)</span></label>
      </section>
      ${leaderboardCard()}
      <section class="card"><button class="btn ghost danger" data-act="resetScores" data-confirm="Reset everyone's points to zero?">Reset leaderboard</button></section>`;
  }

  // ───────────── events ─────────────
  const simple = ['ready', 'voteReady', 'start', 'startClues', 'skipTurn', 'startVote', 'closeVote', 'nextRound', 'endGame', 'lobby', 'clearFriends', 'clearNextWord', 'resetScores', 'resetUsed'];
  const H = {
    toggleHost: () => { ui.hostOpen = !ui.hostOpen; render(); },
    hostTab: (b) => { ui.hostTab = b.dataset.tab; render(); },
    toggleReveal: () => { ui.reveal = !ui.reveal; render(); },
    clueDone: () => act('clue', { text: '' }),
    vote: (b) => act('vote', { target: b.dataset.target }),
    copy: (b) => copyText(b.dataset.text),
    removeMyWord: (b) => act('removeMyWord', { id: b.dataset.id }),
    removeWord: (b) => act('removeWord', { id: b.dataset.id }),
    removeFriendWord: (b) => act('removeFriendWord', { id: b.dataset.id }),
    approve: (b) => act('reviewWords', { ids: [b.dataset.id], approve: true }),
    reject: (b) => act('reviewWords', { ids: [b.dataset.id], approve: false }),
    approveAll: () => act('reviewWords', { all: true, approve: true }),
    rejectAll: () => act('reviewWords', { all: true, approve: false }),
    openReview: () => { ui.hostOpen = true; ui.hostTab = 'words'; render(); },
    clearCustom: (b) => act('clearCustom', { category: b.dataset.cat || null }),
    kick: (b) => act('kick', { target: b.dataset.target }),
    acceptGuess: (b) => act('acceptGuess', { index: +b.dataset.index }),
    catsAll: () => act('settings', { patch: { enabledCategories: S.host.categories.map((c) => c.name) } }),
    catsNone: () => act('settings', { patch: { enabledCategories: [] } }),
    rename: () => {
      const n = prompt('Change your name:', S.me.name);
      if (n && n.trim() && n.trim() !== S.me.name) join(n.trim());
    },
  };
  simple.forEach((a) => { H[a] = () => act(a); });

  const clearInputs = (...ids) => ids.forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  const val = (id) => (document.getElementById(id) || {}).value || '';

  const F = {
    join: () => { const n = val('joinName').trim(); if (!n) return toast('Enter your name', true); join(n); },
    clue: async () => {
      const t = val('clueText').trim();
      if (!t) return toast('Type a clue first', true);
      const r = await act('clue', { text: t });
      if (r.ok) clearInputs('clueText');
    },
    guess: async (f) => {
      const input = f.querySelector('input');
      const t = input.value.trim();
      if (!t) return;
      if (input.id === 'impGuess' && !confirm(`Guess “${t}”? If you're wrong, you're out.`)) return;
      const r = await act('guess', { text: t });
      if (r.ok) clearInputs(input.id);
    },
    submitWord: async () => {
      const r = await act('submitWord', { word: val('fwWord'), hint: val('fwHint') });
      if (r.ok) clearInputs('fwWord', 'fwHint');
    },
    addWords: async () => {
      const r = await act('addWords', { category: val('cwCat'), text: val('cwText') });
      if (r.ok) clearInputs('cwText');
    },
    setNextWord: async () => {
      const r = await act('setNextWord', { word: val('nwWord'), category: val('nwCat'), hint: val('nwHint') });
      if (r.ok) { clearInputs('nwWord', 'nwCat', 'nwHint'); toast('Next game will use that word.'); }
    },
  };

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || !H[b.dataset.act]) return;
    if (b.dataset.confirm && !confirm(b.dataset.confirm)) return;
    e.preventDefault();
    H[b.dataset.act](b, e);
  });
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.role-card')) { e.preventDefault(); H.toggleReveal(); }
  });
  document.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (F[f.dataset.form]) F[f.dataset.form](f);
  });
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.setting) {
      act('settings', { patch: { [el.dataset.setting]: el.type === 'checkbox' ? el.checked : el.value } });
    } else if (el.classList.contains('cat-chk')) {
      const cats = [...document.querySelectorAll('.cat-chk')].filter((c) => c.checked).map((c) => c.dataset.cat);
      act('settings', { patch: { enabledCategories: cats } });
    }
  });
  document.addEventListener('toggle', (e) => {
    const k = e.target.dataset && e.target.dataset.toggle;
    if (k) ui[k] = e.target.open;
  }, true);

  let toastTimer = null;
  function toast(msg, isErr) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, 3200);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(() => toast('Copied!'), () => prompt('Copy this:', text));
    } else {
      prompt('Copy this:', text);
    }
  }

  // ───────────── boot ─────────────
  if (LS.get('name')) join(LS.get('name'));
  else { ui.needName = true; render(); }
})();
