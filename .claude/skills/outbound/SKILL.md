---
description: Run and answer questions about this LinkedIn and X outbound engine (invites, first messages, follow-ups and answers drafted by Claude, approved in Slack, sent through Unipile via Corsair). Use when asked about outbound status, leads, drafts, approvals, replies, follow-ups, pausing, enrolling or changing the engine.
---

# Outbound engine

The engine sends LinkedIn invites, first messages, follow-ups and InMails from the senders set up with `outbound sender add`, and posts every draft in the Slack review channel for approval. Nothing reaches a lead until an approver approves that exact message, or a sender's settings let that kind go out on its own.

Run commands from the repo root as `pnpm -s outbound <command>`. `pnpm -s outbound help` lists them all. `OUTBOUND_LIVE=1` in `.env.local` means approved messages really send; `status` prints the mode.

## Read whenever asked

`status`, `review` (drafts waiting, with ids), `people --q NAME`, `sender list`, `meetings`, `webhooks`, the service logs, and the database read-only. Answer with names, ids and counts.

In `status`, `resolve` touches are profile reads: they run without approval and reach nobody. Messages are the `invite`, `dm1`, `dm2`, `inmail`, `inmail_paid` and `reply` touches.

## Do when the owner asks for that exact thing, then say what you did

- Approve: `approve <ids> --by <who>`. Reject: `reject <ids> --reason "…" --by <who>`. Change a draft: `edit <id> --text "…"`.
- Stop one person or company: `stop <person id | email | linkedin url> --reason "…"`, or `suppress --email | --domain | --linkedin`.
- Pause or resume a sender: `sender pause ID`, `sender resume ID`.
- After any of these, run `tick` so it takes effect now, and report the ids and what changed.

Only act on the ids or people named. "Approve them all" means the drafts `review` lists right now: list them back with the ids you approved.

## Ask first, and wait for a yes

Enrolling a new batch (`enroll`), changing caps, hours, voice or auto-approval (`sender set`), editing `config/` (what drafts may claim), turning `OUTBOUND_LIVE` on or off, approving by `--kind` in bulk, and any change to the database by hand. Say what will happen and to how many people.

## How a sequence runs

- Monday to Friday, 9:00 to 17:00 in the lead's time zone, for invites and first messages. Answers to replies go out any time.
- Day 0: a profile read, then an invite (A tier gets a note when the sender has Premium) or a free InMail to an open profile.
- First message after they accept. Follow-up 4 days later if they haven't replied (or `follow_up_days` from `config/first-touch.json`). The sequence ends 7 days after that.
- Not accepted: an A-tier lead may get one paid InMail on day 10; the invite is withdrawn on day 21.

## Replies

Claude sorts each reply: interested, not interested, out of office, redirect, role change, neutral or automatic. Out of office moves the next step past the return date, and an automatic reply changes nothing. Any other reply stops every message to that person and their company, "don't contact me" goes on the do-not-contact list, and an answer is drafted from the whole conversation. When their last message only closes the loop (thanks, ok, a booked call) no answer is drafted.

- An answer waits until the lead has been quiet for 5 minutes, so several messages get one answer.
- A sender with `answer_after_minutes` in its config lets an untouched answer go out after that many minutes; ❌ or a thread reply stops it.
- Writing to a lead yourself in LinkedIn ends their sequence and closes a waiting answer.
- LinkedIn chats can be read only about 100 times a day per account through Unipile: never add jobs that read chats; the engine keeps every message it sees in `outbound_message`.

## X

- X senders (`--channel x`) send first DMs and follow-ups through the X API, up to 15 a day, and suggest public-reply angles when DMs are closed; a person posts those by hand.
- Replies arrive in encrypted X Chat. Without the reader (`xchat/install.sh`) a reply shows as a card without its text. With `x_answers: api` (needs that person's sending key) an approved answer is sent sealed; otherwise the person sends it in the X app and the card closes when their message shows up.
- Never ask anyone for their X Chat PIN in chat, and never switch a sender to `--x-answers api` without its owner's yes.

## Teaching the drafts

When the owner edits or rejects drafts, write what the change teaches as one short bullet in `config/learned-rules.md`. Every later draft and rewrite reads that file, with no restart.

## Changing the code

Run `pnpm test` and `pnpm validate`, then restart the service (`systemctl --user restart outbound` with `deploy/outbound.service`).
