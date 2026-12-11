---
version: 1
slug: "src-ui-views-dashboardview-tsx"
primary_target: "src/ui/views/DashboardView.tsx"
related_targets: ["src/ui/components/SignIn.tsx"]
---

# Dashboard (home) + sign-in

Scope: the Dashboard view (`src/ui/views/DashboardView.tsx`, the UI's home route) and the sign-in page for self-hosted servers. Mode: Operate. Extends the established Coplan world (style.css tokens, rail, pills, progress bars); no DESIGN.md change.

Audience/job: one developer with several agents across machines, on desktop and phone equally. Job: triage what needs them, then see where every plan stands.

## Direction contract

THESIS: One table of every plan, sorted by how long it has been waiting on you; the "Needs you" column is the inbox. Refuses the separate-inbox-plus-kanban dashboard.
OWN-WORLD: Existing Coplan tokens: cool neutral canvas, white base table, blue accent for primary actions, amber (attention) for anything waiting on the user (3px left edge, pills, age), red only for failing checks. Mono for repo/branch/machine.
STORY: The user sees how many items need them and the oldest wait, acts on the top row with one button, expands a row to act on each of several items, and scans status/progress for the rest.
FIRST VIEWPORT: Top bar "Dashboard" + "N need you · oldest Xm" pill. Filter chips (Needs you default, All, per status). Table: chevron + plan title/repo·branch | Needs you (kind pill, age, one-line context) | Status pill | Progress bar n/m | Agent tag + machine | primary action. Rows with >1 item expand inline to a sub-list, one action per item. "Recent" activity line below. Phone (≤640px): same order as stacked cards, expanded items inline, full-width primary action.
FORM: Table of plans, position 3 on my ordered list, seed:27351279bc89a48b. User amended: every row expands to list all its pending items.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Sketches
.impeccable/mocks/decision/a.html (desktop, expanded row), m.html (phone), login.html (sign-in, error state).

## Unresolved
- Stale sessions (idle for hours, never ended): show greyed with "possibly stale", not as attention.
- Sign-in error backoff copy depends on the server's actual backoff.
