# Outbound starter

A LinkedIn outbound engine that runs from your own account. It sends connection invites, first messages, follow-ups and InMails. Claude writes every message for the one person it goes to, and nothing reaches a lead until someone approves it in Slack. Replies are read and sorted, and Claude drafts an answer that waits for the same approval.

It reaches LinkedIn through [Unipile](https://www.unipile.com) and Slack through [Corsair](https://corsair.dev), so the engine never holds those keys itself.

## What it does

- **A sequence per lead**, Monday to Friday, 9:00 to 17:00 in the lead's own time zone:
  - Day 0: a profile read (the lead isn't notified), then an invite, or a free InMail to an open profile.
  - A first message after they accept, and a follow-up 4 days later if they haven't replied.
  - An unaccepted invite is withdrawn on day 21. A-tier leads can get one paid InMail on day 10.
- **Every message is drafted for one person** from their profile, their recent posts and a short web research note. It may say only what your brief allows.
- **You approve in Slack.** Each draft is posted in your channel: ✅ sends it, ❌ drops it, and a reply in the thread rewrites it. You can let the plain first touches go out without approval.
- **Replies.** Each reply is sorted (interested, not interested, out of office, redirect, and so on). Any real reply stops the sequence for that person and their company. "Don't contact me" puts them on a do-not-contact list. An answer is drafted and waits for your ✅, or goes out on a timer you set.
- **Answers go out any time**, nights and weekends included, because the lead is usually still in the chat. Invites and first messages keep working hours.
- **Caps and safety.** It works one account at a time with daily and weekly caps, ramps a new account up slowly, and pauses on any LinkedIn pushback (a 429). Nothing is sent twice.
- **Learning from your edits.** Write what your edits and ❌s teach as bullets in `config/learned-rules.md`, and every later draft follows them.

## What you need

| | What for | Cost |
| --- | --- | --- |
| [Unipile](https://www.unipile.com) account with your LinkedIn connected | sending and reading LinkedIn | paid, about $50 a month |
| [Corsair](https://corsair.dev) account with Unipile and Slack connected | the engine reaches both through one link | free to start |
| Anthropic API key (or a Claude Code login) | drafting, research, sorting replies | usage-based, a few cents a lead |
| Postgres, e.g. a free [Neon](https://neon.tech) database | the engine's state | free |
| A machine that stays on (a small server, a Mac mini) | running the engine every few minutes | |
| Node 24 and pnpm | | |

## Setup

1. **Install.** `pnpm install`, then `cp .env.example .env.local` and fill in `DATABASE_URL` and `ANTHROPIC_API_KEY`.
2. **Connect your apps in Corsair.** At corsair.dev, add Unipile (your Unipile DSN and API key) and Slack to your link. LinkedIn itself is connected inside Unipile.
3. **Sign the engine in to Corsair.** `pnpm corsair:login` opens your browser: pick your link and allow it. It writes `CORSAIR_TOKEN_KEY` to `.env.local`. Check it with `pnpm corsair:check`. On Linux, the browser opens through `xdg-open`.
4. **Write your config** (the next section). Start with `config/brief.md`.
5. **Add yourself as a sender.** Your Unipile account id starts with `acc_`:
   ```sh
   pnpm outbound sender add --id me --channel linkedin --account acc_XXXX --owner "Your Name" --tz America/New_York
   pnpm outbound sender set me --slack-channel C0123ABCD
   ```
   It reads your profile to see whether you have LinkedIn Premium (notes on invites, InMails). `pnpm outbound samples --ids 1,2 --out samples.md --sender me` drafts a few messages without saving anything.
6. **Set the review channel.** Put `OUTBOUND_SLACK_CHANNEL` and `OUTBOUND_SLACK_APPROVERS` (your Slack user id) in `.env.local`, and invite the Slack app to that channel.
7. **Import leads and enroll them.** The columns `examples/leads.csv` shows are the ones the engine reads, and `linkedin_url` is the one that matters:
   ```sh
   pnpm outbound import my-leads.csv
   pnpm outbound enroll --sender me --segment founders --limit 20
   ```
8. **Watch a dry run.** `pnpm outbound tick` plans and drafts everything and posts the drafts in Slack, but sends nothing while `OUTBOUND_LIVE` is unset. Read the drafts, then fix your brief until they sound right.
9. **Go live.** Set `OUTBOUND_LIVE=1`, then run `pnpm outbound run --every 4`, or install `deploy/outbound.service` so it keeps running.

`pnpm outbound help` lists every command. `pnpm outbound status` shows what is queued, sent and capped.

## Your config

Everything about your company lives in `config/`. The code reads it at start, so restart the engine after a change.

| File | What it holds |
| --- | --- |
| `brief.md` | What you sell, the one-liner, the offer, the easy first question, who you write to, and what never to say. **The drafts may say nothing that isn't here.** |
| `company.json` | Your company name, website, and codes that keep their capitals in lowercase messages. |
| `voices.json` | How each sender writes: tone notes and a few real lines from their own messages, plus whether they write in lowercase. Keyed by sender id. |
| `segments.json` | Optional groups of leads (`enroll --segment founders`), each with extra lines per message kind (`invite`, `dm1`, `dm2`, `inmail`, `reply`). |
| `first-touch.json` | Optional: one fixed first message for a segment, to test a plain opener against drafts. |
| `learned-rules.md` | Bullets the drafts follow, learned from your edits and ❌s. |

Tips that worked for us:

- Keep first messages short and about them: one specific thing they're doing now and one easy question. No pitch, no link.
- Say what you do only in the follow-up or when they ask.
- Don't open every message with "hey <name>,". Inside a conversation the engine never greets again.
- When you offer a call, say what it's for, and offer it once.
- Read the first 20 drafts closely and turn every fix into a line in the brief or a learned rule.

## Running it with an agent

`.claude/skills/outbound/SKILL.md` teaches Claude Code (or any agent that reads skills) to run the engine for you: check status, approve or reject drafts, stop a lead, and pause your account. It lists what it may do on its own and what it must ask you first.

## Development

`pnpm test` runs the engine's tests on an in-memory database, with their own config in `tests/fixtures/config`. `pnpm validate` runs lint and the type check.

Optional parts that are in the code but not set up here: email sequences through Instantly, X (Twitter) DMs and answers, a Unipile webhook for instant replies (polling is the default), and reading booked calls from Cal.com.

## License

MIT, see `LICENSE`.
