# Krikbuzz Live

A mobile-first live cricket match centre with a Node.js API, SQLite storage, a WebSocket ball feed, fan predictions, chat, and match Q&A.

## Run locally

Requires Node.js 22.5 or later (SQLite uses the built-in `node:sqlite` module).

```powershell
npm install
$env:TOKEN_SECRET = "replace-with-a-long-random-secret"
npm start
```

Open <http://localhost:3000>. The `demo` match is seeded automatically and the simulator records a ball every 2.5 seconds. The database is saved at `data/krikbuzz.sqlite`.

To enable an administrator account, configure `ADMIN_EMAIL` and an `ADMIN_PASSWORD` of at least 12 characters before starting the server. Admin privileges are never accepted from signup input. The admin-only `POST /api/matches/:id/simulate` endpoint adds a delivery.

An OpenAI-compatible chat-completions provider can optionally power asynchronous ball commentary, grounded answer phrasing, and chat moderation. Configure `LLM_API_KEY`, `LLM_BASE_URL` (defaults to `https://api.openai.com/v1`), and `LLM_MODEL` (defaults to `gpt-4o-mini`). Without a provider, commentary and moderation use local deterministic fallbacks, and Ask the match answers only supported questions from stored scorecard facts. The Q&A model output is accepted only if it exactly matches the server's verified answer.

## API

- `GET /api/health`
- `POST /api/auth/signup` `{ "email", "password", "name" }`
- `POST /api/auth/login` `{ "email", "password" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>`
- `GET /api/matches/:id/chat`
- `GET /api/matches/:id/predictions?innings=<n>&over=<n>` (authenticated user's prediction)
- `POST /api/matches/:id/predictions` `{ "innings", "over", "bucket" }`
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{ "text" }`
- `POST /api/matches/:id/ask` `{ "question" }`
- `POST /api/matches/:id/simulate` (admin only)
- WebSocket: `/ws?matchId=demo&since=<seq>`

Prediction over numbers are one-based. The server only accepts a prediction for the next over that has not started. WebSocket replay is sent in ascending sequence order before that connection is subscribed to live broadcasts.

Fans can ask a continuous stream of match questions in the live chat by prefixing a message with `?` (for example, `? Who is the top scorer?`). The question and the scorecard-grounded `Krikbuzz AI` answer are persisted and broadcast to every connected fan.

## Tests

```powershell
npm test
```

SQLite is synchronous and appropriate for this single-process demo. For a large multi-instance deployment, replace the in-process WebSocket fan-out with a shared pub/sub layer (such as Redis), use a horizontally scalable persistent database, and partition/retain the ball and chat history.
