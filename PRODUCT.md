# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One developer running several coding-agent sessions (Claude Code, Codex, Cursor) at once, across their own machines: desktop, laptop and cloud containers. They check in from a desktop beside the editor and from a phone away from the desk, about equally. Team use is not a goal.

## Product Purpose

Coplan gives a coding agent's plan a place to live outside the chat: the agent publishes a design (architecture diagrams with linked tasks), the user reshapes and confirms it, the agent breaks it into a task list, the user submits it, and the build is followed on a board. Coplan does not build; it hands off to a harness and tracks it. Success: the user always knows what needs them, and where every plan stands, without opening each chat.

## Positioning

Two explicit human sign-offs (confirm design, submit plan) between agent and build, with the plan as a shared, editable artifact rather than chat text. One plugin for Claude Code, Codex and Cursor.

## Operating Context

- Runs as a local daemon with a browser UI, or self-hosted on a homelab/cloud server reached through an SSH tunnel, a TLS reverse proxy or a tunnel (Cloudflare, Tailscale).
- Agents ask questions and wait on permissions; tasks wait on the user's review; plans wait on sign-off. These are the moments the user must act.
- Answering an agent happens in the agent (its app or web link), not in Coplan.

## Capabilities and Constraints

- Plan statuses the user sees: planning, in progress, review, done. Phases beneath: planning, tasking, submitted, building, finalizing, landing, built, handed-off.
- Session data already streamed live: status, waiting question, tasks awaiting review, open threads, unread-by-agent changes, task counts, repo, branch, agent kind, surface/link.
- Auth: bearer keys (`COPLAN_TOKEN`); no user accounts. Identity, if any, comes from a proxy.
- Open-source (MIT), no telemetry, no hosted service.

## Brand Commitments

Name "Coplan". Plain, precise voice that addresses the user directly and says what happens next.

## Evidence on Hand

Screenshots in `docs/images/`. No testimonials, customers or usage numbers exist; do not invent them.

## Product Principles

1. What needs the user comes first; everything else is context.
2. The agent's state is shown truthfully, including stale or crashed sessions.
3. Link to the exact place to act; never make the user hunt.
4. Local-first and private: nothing leaves the user's own server.

## Accessibility & Inclusion

Keyboard-operable throughout, live regions for status changes, reduced-motion respected, light and dark themes (existing UI conventions).
