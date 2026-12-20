#!/usr/bin/env python3
"""
Imposter — a self-hosted party game for you and your friends.

Run:   python3 server.py            (Python 3.8+, standard library only — nothing to install)
Then:  ngrok http 3000              (share the https link with friends)

Everyone except the imposter(s) gets the same secret word. Players take turns giving a
one-word clue, then vote on who they think the imposter is. The host (you) controls the
words, the settings and the flow from the Host panel.
"""
import json
import mimetypes
import os
import queue
import random
import re
import secrets
import socket
import sys
import threading
import time
import unicodedata
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

from words import BUILTIN

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, 'public')
DATA_FILE = os.path.join(BASE_DIR, 'data.json')
PORT = int(os.environ.get('PORT', '3000'))
MAX_PLAYERS = 30
MAX_BODY = 64 * 1024
GUESS_SECONDS = 45
rng = random.SystemRandom()

DEFAULT_SETTINGS = {
    'imposterCount': 'auto',          # 'auto' | 'random' | '1'..'6'
    'revealImposterCount': True,      # tell everyone how many imposters there are
    'impostersKnowEachOther': False,
    'showCategoryToImposter': True,
    'showHintToImposter': True,       # hints exist for custom / friend words that have one
    'wordSource': 'mix',              # 'mix' | 'builtin' | 'custom' | 'friends'
    'enabledCategories': list(BUILTIN.keys()),
    'clueMode': 'typed',              # 'typed' (type clue in app) | 'verbal' (say it, tap Done)
    'clueTimer': 45,                  # seconds per turn, 0 = no timer
    'clueRounds': 1,                  # clue rounds before discussion/voting
    'voteTimer': 60,                  # seconds, 0 = no timer
    'hostPlays': True,                # False = host is a moderator who sees everything
    'imposterNeverFirst': True,
    'allowImposterGuess': True,       # imposter may guess the word any time (wrong = out)
    'lastChanceGuess': True,          # voted-out imposter gets one guess at the word
    'allowFriendWords': True,         # players can add words to the pool (any time, even mid-game)
    'reviewFriendWords': True,        # host approves/rejects submitted words before they can come up
    'locked': False,                  # no new players can join
}
CHOICES = {
    'imposterCount': ['auto', 'random', '1', '2', '3', '4', '5', '6'],
    'wordSource': ['mix', 'builtin', 'custom', 'friends'],
    'clueMode': ['typed', 'verbal'],
}
BOUNDS = {'clueTimer': (0, 300), 'voteTimer': (0, 600), 'clueRounds': (1, 5)}

LOCK = threading.RLock()


# ───────────────────────────── helpers ─────────────────────────────
class GameError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def fail(message, code=None):
    raise GameError(message, code)


def now_ms():
    return int(time.time() * 1000)


def uid():
    return secrets.token_hex(6)


def shuffled(items):
    items = list(items)
    rng.shuffle(items)
    return items


def norm(s):
    s = unicodedata.normalize('NFKD', str(s or '')).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]', '', s)


def same_word(a, b):
    a, b = norm(a), norm(b)
    if not a or not b:
        return False
    return a == b or a + 's' == b or b + 's' == a or a + 'es' == b or b + 'es' == a


def clean(s, limit):
    s = re.sub(r'[\x00-\x1f\x7f]', '', str(s if s is not None else ''))
    return re.sub(r'\s+', ' ', s).strip()[:limit]


# ───────────────────────────── persistence ─────────────────────────────
data = {'adminKey': None, 'settings': {}, 'customWords': [], 'friendWords': [], 'pendingWords': [],
        'scores': {}, 'usedWords': [], 'nextWord': None, 'knownCategories': []}
try:
    with open(DATA_FILE, encoding='utf-8') as f:
        data.update(json.load(f))
except FileNotFoundError:
    pass
except Exception as e:  # corrupted file: start fresh but keep a backup
    print(f'! Could not read data.json ({e}); starting fresh.')
    try:
        os.replace(DATA_FILE, DATA_FILE + '.bad')
    except OSError:
        pass

ADMIN_KEY = os.environ.get('ADMIN_KEY') or data.get('adminKey') or secrets.token_hex(5)
data['adminKey'] = ADMIN_KEY
settings = dict(DEFAULT_SETTINGS)
settings.update({k: v for k, v in (data.get('settings') or {}).items() if k in DEFAULT_SETTINGS})
# Drop categories that no longer exist; switch on any category that's new in words.py.
_known = set(data.get('knownCategories') or [])
settings['enabledCategories'] = [c for c in settings['enabledCategories'] if c in BUILTIN]
settings['enabledCategories'] += [c for c in BUILTIN if c not in _known and c not in settings['enabledCategories']]
if not settings['enabledCategories']:
    settings['enabledCategories'] = list(BUILTIN.keys())
data['knownCategories'] = list(BUILTIN.keys())
settings['locked'] = False
data['settings'] = settings

_save_timer = None


def save():
    global _save_timer

    def write():
        with LOCK:
            payload = json.dumps(data, indent=2, ensure_ascii=False)
        tmp = DATA_FILE + '.tmp'
        try:
            with open(tmp, 'w', encoding='utf-8') as f:
                f.write(payload)
            os.replace(tmp, DATA_FILE)
        except OSError as e:
            print('! Saving data.json failed:', e)

    if _save_timer:
        _save_timer.cancel()
    _save_timer = threading.Timer(0.3, write)
    _save_timer.daemon = True
    _save_timer.start()


def name_key(name):
    return name.strip().lower()


def score_of(name):
    return data['scores'].get(name_key(name)) or {'name': name, 'points': 0, 'wins': 0, 'games': 0}


def add_score(name, pts, win, sign=1):
    s = data['scores'].setdefault(name_key(name), {'name': name, 'points': 0, 'wins': 0, 'games': 0})
    s['name'] = name
    s['points'] += sign * pts
    s['games'] += sign
    if win:
        s['wins'] += sign


# ───────────────────────────── state ─────────────────────────────
class Player:
    def __init__(self, pid, token, name, is_host):
        self.pid = pid
        self.token = token
        self.name = name
        self.is_host = is_host
        self.joined_at = now_ms()
        self.streams = set()

    @property
    def connected(self):
        return bool(self.streams)


class Game:
    def __init__(self, **kw):
        self.__dict__.update(kw)


players = {}          # pid -> Player (insertion ordered)
kicked = set()
game = None
public_url = None     # detected ngrok URL
_timer = None


def clear_timer():
    global _timer
    if _timer:
        _timer.cancel()
        _timer = None


def set_timer(seconds, fn):
    """Run fn (under the lock) after `seconds`, replacing any pending phase timer."""
    global _timer
    clear_timer()

    def run():
        global _timer
        with LOCK:
            if _timer is not t:
                return
            _timer = None
            try:
                fn()
            except GameError:
                pass
            except Exception as e:  # never let a timer kill the game
                print('! timer error:', repr(e))
            broadcast()

    t = threading.Timer(seconds, run)
    t.daemon = True
    _timer = t
    t.start()


def add_log(text):
    if game:
        game.log.append({'t': now_ms(), 'text': text})


def pname(pid):
    if game and pid in game.names:
        return game.names[pid]
    p = players.get(pid)
    return p.name if p else 'Someone'


def alive_list():
    return [i for i in game.participants if i in game.alive]


def current_turn():
    if game and game.phase == 'clues' and game.turn_index < len(game.turn_order):
        return game.turn_order[game.turn_index]
    return None


def is_connected(pid):
    p = players.get(pid)
    return bool(p and p.connected)


# ───────────────────────────── words ─────────────────────────────
def pick_word():
    if data.get('nextWord'):
        w = data['nextWord']
        data['nextWord'] = None
        save()
        return {**w, 'source': 'host'}

    used = set(data['usedWords'])
    pools = {
        'builtin': lambda: [{'word': w, 'category': c, 'hint': ''}
                            for c in settings['enabledCategories'] for w in BUILTIN.get(c, [])],
        'custom': lambda: [{'word': w['word'], 'category': w.get('category') or 'Custom',
                            'hint': w.get('hint') or '', 'id': w['id']} for w in data['customWords']],
        'friends': lambda: [{'word': w['word'], 'category': w.get('category') or 'Friend pick',
                             'hint': w.get('hint') or '', 'id': w['id'], 'ownerId': w['by'],
                             'seenByHost': bool(w.get('seenByHost'))}
                            for w in data['friendWords']],
    }
    sources = ['builtin', 'custom', 'friends'] if settings['wordSource'] == 'mix' else [settings['wordSource']]
    cands = [(s, pools[s]()) for s in sources]
    cands = [(s, lst) for s, lst in cands if lst]
    if not cands:
        fail('No words available. Add custom words or enable some categories in Host → Words.')
    fresh = [(s, [w for w in lst if norm(w['word']) not in used]) for s, lst in cands]
    fresh = [(s, lst) for s, lst in fresh if lst]
    if not fresh:  # every word has been used once: start over
        data['usedWords'] = []
        fresh = cands
    src, lst = rng.choice(fresh)  # pick a source first so small custom lists still come up often
    w = rng.choice(lst)
    data['usedWords'].append(norm(w['word']))
    data['usedWords'] = data['usedWords'][-2000:]
    if src == 'friends':  # friend words are single-use
        data['friendWords'] = [x for x in data['friendWords'] if x['id'] != w['id']]
    save()
    return {**w, 'source': src}


def compute_imposter_count(n):
    auto = max(1, n // 6)
    choice = settings['imposterCount']
    if choice == 'auto':
        k = auto
    elif choice == 'random':
        k = rng.randint(1, auto + 1)
    else:
        k = int(choice)
    most = max(1, (n + 1) // 2 - 1)  # imposters must start outnumbered
    return max(1, min(k, most))


# ───────────────────────────── game flow ─────────────────────────────
def start_game():
    global game
    if game and game.phase != 'over':
        fail('A game is already running.')
    ids = [p.pid for p in players.values() if p.connected and (settings['hostPlays'] or not p.is_host)]
    if len(ids) < 3:
        fail('Need at least 3 connected players to start.')
    w = pick_word()
    n = compute_imposter_count(len(ids))
    # Whoever already knows the word can't be the imposter: the friend who submitted it, and the
    # host for words they typed, preset or approved from the review queue.
    host_knows = w['source'] in ('host', 'custom') or (w['source'] == 'friends' and w.get('seenByHost'))
    eligible = [i for i in ids if i != w.get('ownerId') and not (host_knows and players[i].is_host)]
    n = max(1, min(n, len(eligible)))
    imposters = set(shuffled(eligible)[:n])
    clear_timer()
    game = Game(
        id=uid(), phase='reveal', word=w['word'], category=w.get('category') or '',
        hint=w.get('hint') or '', source=w['source'],
        participants=shuffled(ids), names={i: players[i].name for i in ids},
        imposters=imposters, alive=set(ids), out={}, ready=set(), vote_ready=set(),
        round=1, clue_round=1, turn_order=[], turn_index=0, turn_ends_at=None,
        clues=[], votes={}, vote_ends_at=None, results=[], guess_pid=None, guess_ends_at=None,
        guesses=[], winner=None, win_reason='', score_log=[], log=[], started_at=now_ms(),
    )
    add_log(f'Game started with {len(ids)} players.')


def maybe_start_clues():
    if game.phase != 'reveal':
        return
    waiting = [i for i in alive_list() if is_connected(i) and i not in game.ready]
    if not waiting:
        begin_clue_round(reshuffle=True)


def begin_clue_round(reshuffle):
    game.phase = 'clues'
    if reshuffle or not game.turn_order:
        order = shuffled(alive_list())
    else:
        order = [i for i in game.turn_order if i in game.alive]
    if settings['imposterNeverFirst'] and order and order[0] in game.imposters:
        for idx, i in enumerate(order):
            if i not in game.imposters:
                order.insert(0, order.pop(idx))
                break
    game.turn_order = order
    game.turn_index = 0
    start_turn()


def start_turn():
    clear_timer()
    game.turn_ends_at = None
    while game.turn_index < len(game.turn_order) and game.turn_order[game.turn_index] not in game.alive:
        game.turn_index += 1
    if game.turn_index >= len(game.turn_order):
        end_clue_round()
        return
    pid = game.turn_order[game.turn_index]
    if settings['clueTimer'] > 0:
        game.turn_ends_at = now_ms() + settings['clueTimer'] * 1000

        def timeout():
            if current_turn() == pid:
                record_clue(pid, '', skipped=True)

        set_timer(settings['clueTimer'], timeout)


def record_clue(pid, text, skipped=False):
    game.clues.append({'pid': pid, 'text': text, 'skipped': skipped,
                       'round': game.round, 'clueRound': game.clue_round})
    game.turn_index += 1
    start_turn()


def end_clue_round():
    clear_timer()
    game.turn_ends_at = None
    if game.clue_round < settings['clueRounds']:
        game.clue_round += 1
        begin_clue_round(reshuffle=False)
    else:
        game.phase = 'discussion'
        game.vote_ready = set()


def start_voting():
    if not game or game.phase not in ('clues', 'discussion', 'results'):
        fail("Voting can't start right now.")
    clear_timer()
    game.turn_ends_at = None
    game.phase = 'voting'
    game.votes = {}
    game.vote_ready = set()
    if settings['voteTimer'] > 0:
        game.vote_ends_at = now_ms() + settings['voteTimer'] * 1000
        set_timer(settings['voteTimer'], close_voting)
    else:
        game.vote_ends_at = None


def maybe_close_voting():
    if game and game.phase == 'voting':
        voters = [i for i in alive_list() if is_connected(i)]
        if voters and all(i in game.votes for i in voters):
            close_voting()


def close_voting():
    if not game or game.phase != 'voting':
        return
    clear_timer()
    game.vote_ends_at = None
    tally, skips = {}, 0
    for target in game.votes.values():
        if target == 'skip':
            skips += 1
        else:
            tally[target] = tally.get(target, 0) + 1
    top_count = max(tally.values(), default=0)
    top = [i for i, c in tally.items() if c == top_count]
    eliminated, reason = None, ''
    if top_count == 0:
        reason = 'Nobody got any votes — nobody is out.'
    elif len(top) > 1:
        reason = "It's a tie — nobody is out."
    elif skips >= top_count:
        reason = 'Skip won (or tied) — nobody is out.'
    else:
        eliminated = top[0]
    result = {'round': game.round, 'votes': dict(game.votes), 'tally': tally, 'skips': skips,
              'eliminated': eliminated, 'wasImposter': (eliminated in game.imposters) if eliminated else None,
              'reason': reason, 'tied': top if len(top) > 1 else []}
    game.results.append(result)
    if not eliminated:
        add_log(reason)
        game.phase = 'results'
        return
    eliminate(eliminated, 'voted')
    if result['wasImposter']:
        add_log(f'{pname(eliminated)} was voted out — and was an IMPOSTER!')
        if settings['lastChanceGuess']:
            game.phase = 'guess'
            game.guess_pid = eliminated
            game.guess_ends_at = now_ms() + GUESS_SECONDS * 1000

            def guess_timeout():
                if game and game.phase == 'guess':
                    game.guesses.append({'pid': game.guess_pid, 'text': '', 'correct': False, 'timeout': True})
                    after_elimination()

            set_timer(GUESS_SECONDS, guess_timeout)
            return
    else:
        add_log(f'{pname(eliminated)} was voted out — they were innocent.')
    after_elimination()


def eliminate(pid, how):
    game.alive.discard(pid)
    game.out[pid] = how


def check_win():
    alive_imp = len([i for i in game.imposters if i in game.alive])
    alive_civ = len(game.alive) - alive_imp
    if alive_imp == 0:
        return 'civilians', 'All imposters were caught!'
    if alive_imp >= alive_civ:
        return 'imposters', 'The imposters now equal or outnumber the civilians.'
    return None


def after_elimination():
    game.guess_pid = None
    game.guess_ends_at = None
    w = check_win()
    if w:
        end_game(*w)
    else:
        game.phase = 'results'


def after_removal(pid):
    """A player left mid-phase (kicked / left / bad guess): keep the game moving."""
    w = check_win()
    if w:
        end_game(*w)
        return
    if game.phase == 'clues' and current_turn() == pid:
        game.turn_index += 1
        start_turn()
    elif game.phase == 'voting':
        game.votes.pop(pid, None)
        for voter in [v for v, t in game.votes.items() if t == pid]:
            del game.votes[voter]
        maybe_close_voting()
    elif game.phase == 'guess' and game.guess_pid == pid:
        after_elimination()
    elif game.phase == 'reveal':
        maybe_start_clues()
    elif game.phase == 'discussion':
        maybe_vote_ready()


def maybe_vote_ready():
    if game and game.phase == 'discussion':
        voters = [i for i in alive_list() if is_connected(i)]
        if voters and all(i in game.vote_ready for i in voters):
            start_voting()


def end_game(winner, reason, guesser=None):
    clear_timer()
    game.phase = 'over'
    game.winner = winner
    game.win_reason = reason
    game.turn_ends_at = game.vote_ends_at = game.guess_ends_at = None
    game.guess_pid = None
    if winner:
        for i in game.participants:
            imp = i in game.imposters
            win = (winner == 'imposters') == imp
            pts = (2 if imp else 1) if win else 0
            if i == guesser:
                pts += 1
            add_score(game.names[i], pts, win)
            game.score_log.append({'pid': i, 'name': game.names[i], 'pts': pts, 'win': win})
        save()
    add_log(reason)


def revert_scores():
    for s in game.score_log:
        add_score(s['name'], s['pts'], s['win'], sign=-1)
    game.score_log = []


def remove_from_game(pid, how):
    if game and game.phase != 'over' and pid in game.alive:
        eliminate(pid, how)
        add_log(f'{pname(pid)} left the game.')
        after_removal(pid)


# ───────────────────────────── actions ─────────────────────────────
def join(body):
    pid = clean(body.get('pid'), 64)
    token = clean(body.get('token'), 64)
    name = clean(body.get('name'), 20)
    host_key = body.get('hostKey')
    if not pid or not token:
        fail('Bad request.')
    if pid in kicked:
        fail('The host removed you from this room.', 'kicked')
    p = players.get(pid)
    is_host = bool(host_key) and secrets.compare_digest(str(host_key), ADMIN_KEY)
    if host_key and not is_host:
        fail('That host link is not valid.', 'badhost')
    if name and any(o.pid != pid and o.name.lower() == name.lower() for o in players.values()):
        fail('That name is already taken — pick another one.')
    if p:
        if p.token != token:
            fail('Session mismatch — please reload.', 'rejoin')
        if name:
            p.name = name
        p.is_host = p.is_host or is_host
        return p
    if not name:
        fail('Please enter a name.')
    if settings['locked'] and not is_host:
        fail('The room is locked by the host.')
    if len(players) >= MAX_PLAYERS:
        fail('The room is full.')
    p = Player(pid, token, name, is_host)
    players[pid] = p
    return p


def auth(body_or_qs):
    pid = body_or_qs.get('pid')
    p = players.get(pid)
    if pid in kicked:
        fail('The host removed you from this room.', 'kicked')
    if not p or p.token != body_or_qs.get('token'):
        fail('Please rejoin.', 'rejoin')
    return p


def require_host(p):
    if not p.is_host:
        fail('Only the host can do that.')


def act_ready(p, b):
    if not game or game.phase != 'reveal' or p.pid not in game.alive:
        return
    game.ready.add(p.pid)
    maybe_start_clues()


def act_clue(p, b):
    if not game or game.phase != 'clues':
        fail("It's not the clue phase.")
    if current_turn() != p.pid:
        fail("It's not your turn.")
    text = clean(b.get('text'), 40)
    if settings['clueMode'] == 'typed' and not text:
        fail('Type your clue first.')
    record_clue(p.pid, text)


def act_vote_ready(p, b):
    if not game or game.phase != 'discussion' or p.pid not in game.alive:
        return
    if p.pid in game.vote_ready:
        game.vote_ready.discard(p.pid)
    else:
        game.vote_ready.add(p.pid)
    maybe_vote_ready()


def act_vote(p, b):
    if not game or game.phase != 'voting':
        fail('Voting is not open.')
    if p.pid not in game.alive:
        fail('Only players still in the game can vote.')
    target = b.get('target')
    if target != 'skip' and (target not in game.alive or target == p.pid):
        fail('Invalid vote.')
    game.votes[p.pid] = target
    maybe_close_voting()


def act_guess(p, b):
    text = clean(b.get('text'), 60)
    if not text:
        fail('Type a guess.')
    if not game:
        fail('No game running.')
    if game.phase == 'guess':
        if p.pid != game.guess_pid:
            fail('Only the caught imposter can guess now.')
        ok = same_word(text, game.word)
        game.guesses.append({'pid': p.pid, 'text': text, 'correct': ok})
        clear_timer()
        if ok:
            end_game('imposters', f'{p.name} was caught but guessed the secret word!', guesser=p.pid)
        else:
            add_log(f'{p.name} guessed "{text}" — wrong!')
            after_elimination()
        return
    if not settings['allowImposterGuess']:
        fail('Guessing is turned off.')
    if game.phase not in ('clues', 'discussion', 'voting'):
        fail("You can't guess right now.")
    if p.pid not in game.imposters or p.pid not in game.alive:
        fail('Only imposters still in the game can guess.')
    ok = same_word(text, game.word)
    game.guesses.append({'pid': p.pid, 'text': text, 'correct': ok})
    if ok:
        end_game('imposters', f'{p.name} (imposter) guessed the secret word!', guesser=p.pid)
        return
    eliminate(p.pid, 'guess')
    add_log(f'{p.name} guessed "{text}" — wrong! They were an imposter and are out.')
    after_removal(p.pid)


def act_submit_word(p, b):
    if not settings['allowFriendWords']:
        fail('The host has turned off word submissions.')
    word = clean(b.get('word'), 40)
    hint = clean(b.get('hint'), 80)
    if not word:
        fail('Type a word.')
    everything = data['friendWords'] + data['pendingWords']
    if len([w for w in everything if w['by'] == p.pid]) >= 10:
        fail('You can have up to 10 words waiting or in the pool.')
    if any(norm(w['word']) == norm(word) for w in everything):
        fail('That word is already in the pool.')
    if len(data['pendingWords']) >= 500:
        fail('The review queue is full — ask the host to review some words.')
    entry = {'id': uid(), 'word': word, 'hint': hint, 'by': p.pid, 'byName': p.name, 'at': now_ms()}
    if settings['reviewFriendWords']:
        data['pendingWords'].append(entry)
        msg = 'Sent! The host will review it before it can come up.'
    else:
        data['friendWords'].append(entry)
        msg = 'Added! Nobody can see it until it comes up.'
    save()
    return {'message': msg}


def act_remove_my_word(p, b):
    for key in ('friendWords', 'pendingWords'):
        data[key] = [w for w in data[key] if not (w['id'] == b.get('id') and w['by'] == p.pid)]
    save()


def act_leave(p, b):
    remove_from_game(p.pid, 'left')
    for q in list(p.streams):
        q.put(('close', None))
    players.pop(p.pid, None)


# ── host actions ──
def act_start(p, b):
    require_host(p)
    start_game()


def act_start_clues(p, b):
    require_host(p)
    if game and game.phase == 'reveal':
        begin_clue_round(reshuffle=True)


def act_skip_turn(p, b):
    require_host(p)
    cur = current_turn()
    if not cur:
        fail('Nobody is giving a clue right now.')
    record_clue(cur, '', skipped=True)


def act_start_vote(p, b):
    require_host(p)
    start_voting()


def act_close_vote(p, b):
    require_host(p)
    if not game or game.phase != 'voting':
        fail('Voting is not open.')
    close_voting()


def act_next_round(p, b):
    require_host(p)
    if not game or game.phase != 'results':
        fail('Finish this round first.')
    game.round += 1
    game.clue_round = 1
    begin_clue_round(reshuffle=True)


def act_end_game(p, b):
    require_host(p)
    if not game or game.phase == 'over':
        return
    clear_timer()
    game.phase = 'over'
    game.winner = None
    game.win_reason = 'The host ended the game.'
    game.turn_ends_at = game.vote_ends_at = game.guess_ends_at = None
    game.guess_pid = None


def act_lobby(p, b):
    global game
    require_host(p)
    clear_timer()
    game = None


def act_accept_guess(p, b):
    require_host(p)
    if not game:
        fail('No game.')
    try:
        g = game.guesses[int(b.get('index'))]
    except (TypeError, ValueError, IndexError):
        fail('Guess not found.')
    if g['correct'] or not g['text']:
        fail('That guess can’t be accepted.')
    g['correct'] = True
    g['acceptedByHost'] = True
    if game.phase == 'over':
        revert_scores()
    clear_timer()
    end_game('imposters', f'The host accepted {pname(g["pid"])}’s guess "{g["text"]}" — imposters win!', guesser=g['pid'])


def act_kick(p, b):
    require_host(p)
    t = players.get(b.get('target'))
    if not t:
        fail('Player not found.')
    if t.pid == p.pid:
        fail("You can't kick yourself.")
    kicked.add(t.pid)
    for q in list(t.streams):
        q.put(('kicked', None))
    players.pop(t.pid, None)
    for key in ('friendWords', 'pendingWords'):
        data[key] = [w for w in data[key] if w['by'] != t.pid]
    remove_from_game(t.pid, 'left')


def act_settings(p, b):
    require_host(p)
    for k, v in (b.get('patch') or {}).items():
        if k not in DEFAULT_SETTINGS:
            continue
        default = DEFAULT_SETTINGS[k]
        if isinstance(default, bool):
            settings[k] = bool(v)
        elif isinstance(default, int):
            try:
                n = int(float(v))
            except (TypeError, ValueError):
                continue
            lo, hi = BOUNDS[k]
            settings[k] = max(lo, min(hi, n))
        elif isinstance(default, list):
            settings[k] = [c for c in (v if isinstance(v, list) else []) if c in BUILTIN]
        elif k in CHOICES and str(v) in CHOICES[k]:
            settings[k] = str(v)
    save()


def act_add_words(p, b):
    require_host(p)
    category = clean(b.get('category'), 30) or 'Custom'
    existing = {norm(w['word']) for w in data['customWords']}
    added = 0
    for line in str(b.get('text') or '').splitlines():
        word, _, hint = line.partition('|')
        word, hint = clean(word, 40), clean(hint, 80)
        if not word or norm(word) in existing or len(data['customWords']) >= 3000:
            continue
        existing.add(norm(word))
        data['customWords'].append({'id': uid(), 'word': word, 'category': category, 'hint': hint})
        added += 1
    save()
    return {'message': f'Added {added} word{"s" if added != 1 else ""}.'}


def act_remove_word(p, b):
    require_host(p)
    data['customWords'] = [w for w in data['customWords'] if w['id'] != b.get('id')]
    save()


def act_clear_custom(p, b):
    require_host(p)
    cat = b.get('category')
    data['customWords'] = [w for w in data['customWords'] if cat and w.get('category') != cat]
    save()


def act_clear_friends(p, b):
    require_host(p)
    data['friendWords'] = []
    save()


def act_review_words(p, b):
    """Approve or reject words in the review queue: {ids: [...]} or {all: true}, approve: bool."""
    require_host(p)
    ids = {w['id'] for w in data['pendingWords']} if b.get('all') else set(b.get('ids') or [])
    moved = [w for w in data['pendingWords'] if w['id'] in ids]
    data['pendingWords'] = [w for w in data['pendingWords'] if w['id'] not in ids]
    approve = bool(b.get('approve'))
    if approve:
        existing = {norm(w['word']) for w in data['friendWords']}
        for w in moved:
            if norm(w['word']) not in existing:
                w['seenByHost'] = True
                data['friendWords'].append(w)
                existing.add(norm(w['word']))
    save()
    n = len(moved)
    return {'message': f'{"Approved" if approve else "Rejected"} {n} word{"s" if n != 1 else ""}.'}


def act_remove_friend_word(p, b):
    require_host(p)
    data['friendWords'] = [w for w in data['friendWords'] if w['id'] != b.get('id')]
    save()


def act_set_next_word(p, b):
    require_host(p)
    word = clean(b.get('word'), 40)
    if not word:
        fail('Type a word.')
    data['nextWord'] = {'word': word, 'category': clean(b.get('category'), 30), 'hint': clean(b.get('hint'), 80)}
    save()


def act_clear_next_word(p, b):
    require_host(p)
    data['nextWord'] = None
    save()


def act_reset_scores(p, b):
    require_host(p)
    data['scores'] = {}
    save()


def act_reset_used(p, b):
    require_host(p)
    data['usedWords'] = []
    save()


ACTIONS = {
    'ready': act_ready, 'clue': act_clue, 'voteReady': act_vote_ready, 'vote': act_vote,
    'guess': act_guess, 'submitWord': act_submit_word, 'removeMyWord': act_remove_my_word,
    'leave': act_leave,
    'start': act_start, 'startClues': act_start_clues, 'skipTurn': act_skip_turn,
    'startVote': act_start_vote, 'closeVote': act_close_vote, 'nextRound': act_next_round,
    'endGame': act_end_game, 'lobby': act_lobby, 'acceptGuess': act_accept_guess,
    'kick': act_kick, 'settings': act_settings, 'addWords': act_add_words,
    'removeWord': act_remove_word, 'clearCustom': act_clear_custom, 'clearFriends': act_clear_friends,
    'reviewWords': act_review_words, 'removeFriendWord': act_remove_friend_word,
    'setNextWord': act_set_next_word, 'clearNextWord': act_clear_next_word,
    'resetScores': act_reset_scores, 'resetUsed': act_reset_used,
}


# ───────────────────────────── views ─────────────────────────────
def view_for(p):
    g = game
    part = bool(g) and p.pid in g.participants
    god = bool(g) and p.is_host and not part
    see_all = bool(g) and (g.phase == 'over' or god)

    plist = []
    for x in sorted(players.values(), key=lambda x: x.joined_at):
        sc = score_of(x.name)
        plist.append({'pid': x.pid, 'name': x.name, 'isHost': x.is_host, 'connected': x.connected,
                      'points': sc['points'], 'wins': sc['wins'], 'games': sc['games'],
                      'inGame': bool(g) and x.pid in g.participants})

    gv = None
    if g:
        my_imp = part and p.pid in g.imposters

        def role_visible(i):
            # Your own role (and fellow imposters) only show on the tap-to-reveal card,
            # never in public lists, so someone glancing at your screen learns nothing.
            return see_all or i in g.out

        parts = []
        for i in g.participants:
            d = {'pid': i, 'name': g.names[i], 'alive': i in g.alive, 'out': g.out.get(i),
                 'imposter': (i in g.imposters) if role_visible(i) else None, 'connected': is_connected(i)}
            if g.phase == 'reveal':
                d['ready'] = i in g.ready
            if g.phase == 'voting':
                d['voted'] = i in g.votes
            if g.phase == 'discussion':
                d['voteReady'] = i in g.vote_ready
            parts.append(d)
        gv = {
            'id': g.id, 'phase': g.phase, 'round': g.round, 'clueRound': g.clue_round,
            'clueRounds': settings['clueRounds'], 'clueMode': settings['clueMode'],
            'participants': parts, 'turnOrder': g.turn_order, 'currentTurn': current_turn(),
            'turnEndsAt': g.turn_ends_at, 'clues': g.clues, 'voteEndsAt': g.vote_ends_at,
            'myVote': g.votes.get(p.pid), 'votedCount': len(g.votes), 'results': g.results,
            'guessPid': g.guess_pid, 'guessEndsAt': g.guess_ends_at, 'guesses': g.guesses,
            'winner': g.winner, 'winReason': g.win_reason, 'scoreLog': g.score_log if g.phase == 'over' else [],
            'imposterCount': len(g.imposters) if (settings['revealImposterCount'] or see_all) else None,
            'log': g.log[-40:], 'godView': god,
            'word': g.word if see_all else None, 'category': g.category if see_all else None,
            'hint': g.hint if see_all else None, 'source': g.source if see_all else None,
            'allowImposterGuess': settings['allowImposterGuess'],
        }
        if part:
            gv['me'] = {
                'inGame': True, 'alive': p.pid in g.alive, 'imposter': my_imp,
                'word': None if my_imp else g.word,
                'category': g.category if (not my_imp or settings['showCategoryToImposter']) else None,
                'hint': g.hint if (my_imp and settings['showHintToImposter'] and g.hint) else None,
                'fellows': [g.names[i] for i in g.imposters if i != p.pid] if (my_imp and settings['impostersKnowEachOther']) else [],
            }
        else:
            gv['me'] = {'inGame': False}

    host = None
    if p.is_host:
        host = {
            'customWords': data['customWords'], 'nextWord': data.get('nextWord'),
            'categories': [{'name': c, 'count': len(ws)} for c, ws in BUILTIN.items()],
            'friendCount': len(data['friendWords']),
            'friendContributors': sorted({w.get('byName', '?') for w in data['friendWords']}),
            'pendingWords': [{'id': w['id'], 'word': w['word'], 'hint': w.get('hint', ''), 'byName': w.get('byName', '?')}
                             for w in data['pendingWords']],
            # Words added while review was off stay hidden from the host (so they can still be surprised).
            'friendWords': [{'id': w['id'], 'word': w['word'] if w.get('seenByHost') else None,
                             'hint': w.get('hint', '') if w.get('seenByHost') else '', 'byName': w.get('byName', '?')}
                            for w in data['friendWords']],
            'usedCount': len(data['usedWords']), 'publicUrl': public_url, 'port': PORT,
        }

    board = sorted(data['scores'].values(), key=lambda s: (-s['points'], -s['wins'], s['name'].lower()))
    return {
        'me': {'pid': p.pid, 'name': p.name, 'isHost': p.is_host},
        'players': plist, 'settings': settings, 'game': gv, 'host': host,
        'friendCount': len(data['friendWords']),
        'myWords': [{'id': w['id'], 'word': w['word'], 'hint': w.get('hint', ''), 'status': status}
                    for key, status in (('pendingWords', 'pending'), ('friendWords', 'approved'))
                    for w in data[key] if w['by'] == p.pid],
        'leaderboard': [s for s in board if s['games'] > 0][:30],
        'serverNow': now_ms(),
    }


def broadcast():
    with LOCK:
        for p in list(players.values()):
            if not p.streams:
                continue
            msg = json.dumps(view_for(p), separators=(',', ':'), ensure_ascii=False)
            for q in list(p.streams):
                q.put(('state', msg))


# ───────────────────────────── HTTP ─────────────────────────────
class Handler(BaseHTTPRequestHandler):
    server_version = 'Imposter/1.0'

    def log_message(self, fmt, *args):  # keep the terminal clean
        pass

    def send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length > MAX_BODY:
            fail('Request too large.')
        raw = self.rfile.read(length) if length else b'{}'
        try:
            body = json.loads(raw or b'{}')
        except ValueError:
            fail('Bad request.')
        if not isinstance(body, dict):
            fail('Bad request.')
        return body

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            body = self.read_json()
            with LOCK:
                if path == '/api/join':
                    p = join(body)
                    broadcast()
                    return self.send_json(200, {'ok': True, 'isHost': p.is_host, 'state': view_for(p)})
                if path == '/api/action':
                    p = auth(body)
                    fn = ACTIONS.get(body.get('type'))
                    if not fn:
                        fail('Unknown action.')
                    try:
                        extra = fn(p, body) or {}
                    finally:
                        broadcast()
                    resp = {'ok': True, **extra}
                    if p.pid in players:
                        resp['state'] = view_for(p)
                    return self.send_json(200, resp)
            self.send_json(404, {'ok': False, 'error': 'Not found'})
        except GameError as e:
            self.send_json(400, {'ok': False, 'error': str(e), 'code': e.code})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            print('! error:', repr(e))
            try:
                self.send_json(500, {'ok': False, 'error': 'Server error'})
            except OSError:
                pass

    def do_GET(self):
        url = urlparse(self.path)
        qs = {k: v[0] for k, v in parse_qs(url.query).items()}
        if url.path == '/api/stream':
            return self.stream(qs)
        if url.path == '/api/state':
            try:
                with LOCK:
                    p = auth(qs)
                    return self.send_json(200, {'ok': True, 'state': view_for(p)})
            except GameError as e:
                return self.send_json(400, {'ok': False, 'error': str(e), 'code': e.code})
        self.serve_static(url.path)

    def stream(self, qs):
        q = queue.Queue()
        p = None
        event = None
        with LOCK:
            pid = qs.get('pid')
            p = players.get(pid)
            if pid in kicked:
                event = 'kicked'
            elif not p or p.token != qs.get('token'):
                event = 'rejoin'
            else:
                p.streams.add(q)
                broadcast()  # sends this client its state and tells others it's online
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-cache, no-transform')
            self.send_header('X-Accel-Buffering', 'no')
            self.end_headers()
            if event:
                self.wfile.write(f'retry: 3000\nevent: {event}\ndata: {{}}\n\n'.encode())
                self.wfile.flush()
                return
            self.wfile.write(b'retry: 2000\n\n')
            self.wfile.flush()
            while True:
                try:
                    kind, payload = q.get(timeout=15)
                except queue.Empty:
                    self.wfile.write(b': ping\n\n')
                    self.wfile.flush()
                    continue
                if kind == 'state':
                    # Skip stale snapshots if several queued up.
                    while True:
                        try:
                            nxt = q.get_nowait()
                        except queue.Empty:
                            break
                        if nxt[0] != 'state':
                            kind, payload = nxt
                            break
                        payload = nxt[1]
                if kind == 'state':
                    self.wfile.write(b'data: ' + payload.encode('utf-8') + b'\n\n')
                elif kind == 'kicked':
                    self.wfile.write(b'event: kicked\ndata: {}\n\n')
                    self.wfile.flush()
                    break
                else:
                    break
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            if p and not event:
                with LOCK:
                    p.streams.discard(q)
                    broadcast()

    def serve_static(self, path):
        rel = unquote(path).lstrip('/') or 'index.html'
        full = os.path.normpath(os.path.join(PUBLIC_DIR, rel))
        if not full.startswith(PUBLIC_DIR + os.sep) or not os.path.isfile(full):
            full = os.path.join(PUBLIC_DIR, 'index.html')
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
            ctype += '; charset=utf-8'
        with open(full, 'rb') as f:
            body = f.read()
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        self.wfile.write(body)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64


# ───────────────────────────── ngrok detection ─────────────────────────────
def watch_ngrok():
    """Ask the local ngrok agent (if running) for its public URL so the host panel can show it."""
    global public_url
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while True:
        found = None
        try:
            with opener.open('http://127.0.0.1:4040/api/tunnels', timeout=2) as r:
                tunnels = json.load(r).get('tunnels', [])
            for t in tunnels:
                addr = str(t.get('config', {}).get('addr', ''))
                if t.get('public_url', '').startswith('https') and addr.endswith(str(PORT)):
                    found = t['public_url']
                    break
        except Exception:
            pass
        if found != public_url:
            with LOCK:
                public_url = found
                broadcast()
            if found:
                print(f'\n  🌍 ngrok link for friends:  {found}\n')
        time.sleep(5)


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('10.255.255.255', 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return None


def main():
    mimetypes.add_type('application/javascript', '.js')
    mimetypes.add_type('text/css', '.css')
    try:
        httpd = Server(('0.0.0.0', PORT), Handler)
    except OSError as e:
        print(f'Could not start on port {PORT}: {e}\nTry another port:  PORT=3001 python3 server.py')
        sys.exit(1)
    host_url = f'http://localhost:{PORT}/?host={ADMIN_KEY}'
    ip = lan_ip()
    print('\n  🕵️  IMPOSTER is running!\n')
    print(f'  Your HOST link (keep this private):  {host_url}')
    print(f'  Player link on this Mac:            http://localhost:{PORT}')
    if ip:
        print(f'  Player link on same Wi-Fi:          http://{ip}:{PORT}')
    print(f'\n  To invite friends over the internet, in another terminal run:  ngrok http {PORT}')
    print('  then send them the https://… link ngrok shows (never the ?host= link).')
    print('  Press Ctrl+C to stop.\n')
    threading.Thread(target=watch_ngrok, daemon=True).start()
    if sys.platform == 'darwin' and not os.environ.get('NO_OPEN'):
        threading.Timer(0.8, lambda: webbrowser.open(host_url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('\n  Bye! 👋')
    finally:
        with LOCK:
            payload = json.dumps(data, indent=2, ensure_ascii=False)
        with open(DATA_FILE, 'w', encoding='utf-8') as f:
            f.write(payload)


if __name__ == '__main__':
    main()
