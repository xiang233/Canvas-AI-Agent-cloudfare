# Canvas AI Agent: Cloudflare Edition

**Demo**: https://course-agent.xiang233.com (read-only, answers from my own Canvas data)

An AI-powered Canvas LMS assistant rebuilt on Cloudflare's platform.

**Stack:**
- 🤖 **LLM**: Llama 3.3 70B via Cloudflare Workers AI (no API key needed)
- ⚡ **Agent**: Cloudflare Agents SDK (`AIChatAgent` on Durable Objects)
- 💬 **Chat UI**: Vanilla JS frontend served via Cloudflare Assets
- 🗄️ **State/Memory**: Durable Object SQLite (persists across restarts & deploys)

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Set your secrets

```bash
wrangler secret put CANVAS_URL
# enter: https://wustl.instructure.com

wrangler secret put CANVAS_TOKEN
# enter: your Canvas access token
```

### 3. Run locally

```bash
npm run dev
```

Open http://localhost:5173 (or whatever port Wrangler uses).

> Note: Workers AI bindings work locally with `wrangler dev`, no extra setup needed.

### 4. Test and deploy

```bash
npm test          # offline tests: no network, no keys
npm run deploy    # runs the type check and tests first, deploys only if both pass
```

`wrangler.jsonc` routes the Worker to the demo's custom domain. To deploy your own copy, replace the
`routes` entry with a domain on your Cloudflare account, or remove it and set `"workers_dev": true`.

---

## How it maps to the assignment requirements

| Requirement | Implementation |
|---|---|
| **LLM** | Llama 3.3 70B FP8 via `workers-ai-provider` + Workers AI binding |
| **Workflow / coordination** | `AIChatAgent` on Durable Objects: each session is its own stateful instance |
| **User input (chat)** | WebSocket chat UI, session persisted via `localStorage` |
| **Memory / state** | Durable Object SQLite: `AIChatAgent` persists the conversation, which survives restarts and deploys |

---

## Architecture

```
Browser (index.html)
    │  WebSocket  /agents/canvas-agent/{sessionId}
    ▼
Cloudflare Worker (src/server.ts)
    │  routeAgentRequest()
    ▼
CanvasAgent Durable Object (one per session)
    ├── AIChatAgent (message history in SQLite)
    ├── 1. Plan: Llama picks tools, seeing the student's real course list
    ├── 2. Validate: the plan is checked against the tool registry and course list
    ├── 3. Execute: read-only Canvas calls → fetch() → Canvas REST API
    └── 4. Answer: streamText() → Llama 3.3, from the rendered results
```

Each user gets their own Durable Object instance identified by `sessionId` (stored in `localStorage`).
The agent hibernates when idle (no cost) and wakes on the next message.

Every question costs exactly two model calls (plan, answer), which keeps it predictable and well
inside the Workers AI free allowance.

### One registry, one envelope

`src/tools.ts` is the single source for what the planner is told, how a plan is validated, and how
each result is shown to the model. Every result reaches the model in the same envelope:

```
[canvas_get_announcements · course: Deep Reinforcement Learning · 8 of 18 shown · sorted by posted_at, newest first]
{"title":"…","posted_at":"2025-12-16T17:54:14Z","message":"…"}
```

The header says which course the data belongs to, how many items were cut, and their order. Each
tool declares its fields, sort and row limit as data, so a new tool gets the same guarantees by
adding an entry. The planner picks course ids from the student's real course list, and a call whose
id is not in that list is rejected rather than guessed.

---

## Canvas Tools

All read-only. Course-scoped tools take a `course_id` from the student's course list.

| Category | Tools |
|---|---|
| Courses | `canvas_list_courses`, `canvas_get_modules` |
| Coursework | `canvas_get_assignments`, `canvas_get_quizzes`, `canvas_get_grades` |
| Communication | `canvas_get_announcements`, `canvas_get_discussions` |
| Files | `canvas_get_files`, `canvas_search_files` |
| Deadlines & calendar | `canvas_get_todo_items`, `canvas_get_upcoming_events`, `canvas_get_calendar_events` |
| Groups | `canvas_get_groups` |

---

## Project Structure

```
canvas-agent-cf/
├── src/
│   ├── server.ts             # Worker entry point + CanvasAgent Durable Object (plan, run, answer)
│   ├── tools.ts              # Tool registry: planner prompt, plan validation, result envelope
│   ├── canvas-tools.ts       # Canvas REST API fetch() calls
│   ├── workers-ai-stream.ts  # Drops the duplicate text Workers AI streams in two formats
│   └── agent/prompt.ts       # Answering system prompt
├── test/
│   └── tools.test.ts         # Offline tests (node:test, bundled with esbuild)
├── public/
│   └── index.html            # Chat frontend (vanilla JS, no build step)
├── wrangler.jsonc            # Cloudflare config (Workers AI + Durable Objects + custom domain)
├── package.json
└── tsconfig.json
```
