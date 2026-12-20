# 🕵️ Imposter: your own self-hosted party game

Everyone gets the same secret word except the imposter(s). Players take turns giving a clue, discuss, then vote out who they think is bluffing. You're the host, so you control the words, the settings and the flow.

The backend is **Python 3.8+ using only the standard library**, so there is nothing to install. The frontend is plain HTML/CSS/JS in `public/`.

## Run it

```bash
cd ~/Desktop/imposter
python3 server.py
```

Your browser opens the **host link** (`http://localhost:3000/?host=<your-key>`). Keep that link private because it gives admin powers. The key is saved in `data.json` and stays the same each time you start the server.

### Invite friends with ngrok

In a second Terminal window:

```bash
ngrok http 3000
```

Send friends the `https://….ngrok-free.app` link. After about 5 seconds the link also shows up in your lobby and Host panel with a Copy button. Free ngrok shows a "You are about to visit…" page the first time. Friends just click **Visit Site**.

To start the game and ngrok in one step, double-click **`start.command`** (or run `./start.command`). It runs both, and stopping it with Ctrl+C stops both.

> First time with ngrok: `brew install ngrok`, then `ngrok config add-authtoken <token>` (the token is free at dashboard.ngrok.com).

## How a game goes

1. **Lobby:** friends open the link and type a name. Anyone can **send a word for the pool**, from the lobby or mid-game. Words go to the host's review queue first, so junk and test words never reach a real game. The person who sent a word is never the imposter on it.
2. **Reveal:** everyone taps to peek at their card. Civilians see the word (plus its category). Imposters see "You are the IMPOSTER", plus the category and hint if you turn those on.
3. **Clues:** players go in random order (an imposter never goes first) and type one clue each. There's an optional timer, and you can run 1–5 clue rounds before voting.
4. **Discussion, then vote:** voting starts when everyone taps "ready to vote", or when you start it. A tie or a winning Skip means nobody is out.
5. The person voted out is revealed. A caught imposter gets **one last guess** at the word and steals the win if they get it right.
6. At any time an imposter can **guess the word**. A right guess wins instantly for the imposters. A wrong guess exposes them and they're out.
7. **Civilians win** once every imposter is caught. **Imposters win** when they equal the number of civilians, or when one of them guesses the word.

Points: civilian win +1, imposter win +2, guessing the word +1. The leaderboard is kept across games in `data.json`.

## Your host powers (👑 Host panel)

| Tab | What you can do |
|---|---|
| **Game** | Start game, skip someone's turn, start or close voting, next round, revote after a tie, end game, back to lobby, ngrok invite link |
| **Settings** | Number of imposters (auto = 1 per 6 players, a fixed number, or random), whether imposters see the category or hint, whether imposters know each other, typed or spoken clues, timers, clue rounds, last-chance guess, **"I play too"** (turn it off to moderate and see everything), lock the room |
| **Words** | **Add custom words in bulk** with your own categories and optional imposter hints (`Biryani \| a rice dish`), **pick the exact word for the next game**, choose the word source (mix / only custom / only friends' words / built-in), turn built-in categories on or off. **📥 Review queue:** approve ✓ or reject ✕ the words players send (one at a time or all at once), and remove approved words |
| **Players** | Kick a player, lock the room, reset the leaderboard |

A host bar at the bottom of your screen always shows the next action (Start, Vote now, Next round…). At the end of a game, if an imposter's guess was close but rejected (a typo, say), you can press **Accept** to count it.

## Good to know

- With 13–14 people, **Auto** gives 2 imposters. Try 2 clue rounds and a 30–45 s clue timer.
- You're never made the imposter on a word you've seen (custom words, approved words, a preset word). If you want to be in the imposter draw every game, switch off review in Settings. Words then go straight into the pool without you seeing them.
- Refreshing the page or losing connection is fine. Players rejoin automatically with the same role.
- Custom words, friends' words, scores and settings live in `data.json`. Delete that file to reset everything, including your host key.
- If port 3000 is busy, use `PORT=3001 python3 server.py` (and `ngrok http 3001`).
- To change the built-in words, edit `words.py`.

## Files

```
server.py         game server (Python stdlib: HTTP + Server-Sent Events)
words.py          built-in word bank (AI & LLMs, Cloud & DevOps, Coding, Data, Security, Indian Street Food, Work Tools)
public/           index.html, app.js, style.css (the UI)
start.command     double-click launcher (server + ngrok)
data.json         created on first run: custom words, scores, settings, host key
```
