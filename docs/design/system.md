# ScheduleShare design system

This is the reference for every screen in the app. Read it before changing UI.

## Idea

ScheduleShare is set like a printed timetable: calm, mostly type, and built
around the nine periods of a North Allegheny school day.

- **Numerals hang in one column.** Period numbers are bare figures in a fixed
  left column (`--numeral-column`), and text lines up beside them on every
  screen. No tiles or badges around them.
- **Gold means "happening now" and nothing else.** The period in session gets
  the only shape: a gold tile with the clipped corner from the club mark. Gold
  never marks a button, a selection, a link, or a highlight.
- **Times sit under the numbers.** On My schedule each period number carries its
  start time, from the next school day of that A/B type.
- **Black acts.** Primary buttons, selected tabs, and the chosen option are ink.
- **The class comes first.** The numeral already says which period it is, so
  rows lead with the class name, one line each where there is room.
- **Space and hairlines, not boxes.** Lists, tables, and sections have no
  frames. A box appears only when something floats (dialog, menu, toast).
- **The day line** shows the school day to scale: dark for what is over, gold
  for now. It sits under the phone top bar and in the sidebar, on every page
  that does not already show the full bell board.

## Tokens

All colors, radii, shadows, and type sizes come from `src/styles/tokens.css`.
Feature CSS must use tokens (`var(--…)`) and never raw hex values, so light and
dark themes both work.

| Token | Light | Use |
| --- | --- | --- |
| `--paper` | `#ffffff` | Every page surface, including the sidebar |
| `--chalk` | `#f4f4f4` | Quiet fills: secondary buttons, inputs, notices, hover |
| `--chalk-strong` | `#e9e9e9` | Avatars, empty part of progress bars, pressed fills |
| `--ink` | `#0a0a0a` | Text, primary buttons, selected state, strong rules |
| `--slate` | `#575757` | Secondary text (≥ 7:1 on paper) |
| `--line` | `#e3e3e3` | Hairline dividers |
| `--line-strong` | `#919191` | Input edge, link underline (≥ 3:1) |
| `--gold` | `#faaa13` | Now: the live tile and live progress (with `--on-gold` text) |
| `--gold-ink` | `#8a5b00` | The word "Now" on paper |
| `--danger`, `--success`, `--info` | | Status only |

### Type

Familjen Grotesk (self-hosted, variable 400–700). One family for everything.
Its i-dots merge into the stem at 15 and 16px on ordinary screens, so the scale
goes from 14 straight to 17. Do not add sizes in between. Sharper screens
(phones) use 15 instead of 14, where it draws cleanly. Times and countdowns
use tabular figures via `.numeric`.

| Role | Size / weight |
| --- | --- |
| Countdown (`--text-display`) | 80–128px / 500, tracking −0.05em |
| Page title (`h1`, `--text-2xl`) | 30–36px / 650, tracking −0.022em |
| Dialog title, live class (`--text-xl`) | 26px / 650 |
| Section title (`h2`, `--text-lg`) | 20px / 650 |
| Period numeral | 28px / 450, 700 while live |
| Body and class names (`--text-md`) | 17px / 400, names 600 |
| Secondary (`--text-sm`) | 14px |
| Caption (`--text-xs`) | 13px, sparingly |

Rules:
- Sentence case everywhere. No all-caps labels, no tracked-out eyebrows.
- Do not join metadata with middle dots. Put separate facts in separate
  elements (chips, a definition row, or a short sentence).
- Buttons say exactly what happens ("Import screenshot", "Copy link"). No
  arrow glyphs appended to button text.
- Lines of prose stay under ~70 characters (`max-width: 62ch`).

### Shape and depth

- `--radius-control` 6px: buttons, inputs, chips.
- `--radius-panel` 10px: dialogs, menus, popovers.
- `--radius-pill` 999px: avatars, status pills, the now pill.
- `--chamfer`: the clipped corner, reserved for the live period tile.
- Shadows only on things that float: dialogs, menus, toasts.

### Motion

- Motion answers an action: dialogs/sheets open, rows expand, a toast arrives.
- The one ambient motion is the live progress rule for the current period.
- `prefers-reduced-motion` removes transforms and shortens transitions
  (`src/styles/base.css`).

## Layout

```
Desktop ≥ 1024px                          Mobile < 1024px
  brand                                     ▣     [3] 19:00 left    🔔 (JS)
                Page title      action      ━━━━ day line ━━━━━━━━━━━━━━━━
– Today                                     Page title
  My schedule   1  Class name    detail     1  Class name
  Bell schedule 2  Class name    detail     2  Class name
  Classes      [3] Class name    detail    [3] Class name
  Students      4  Class name    detail     4  Class name
  Schedule Engine
                                            ──────────────────────────
  Right now                                 Today Schedule Bells
  [3] 19:00                                        Classes Students
```

- Content is left-aligned in a column capped by `--content-width` (1040px).
  Reading text is capped at 62ch.
- Pages start with `<PageHeader>`: an `h1` and optional actions on the right. Add
  a one-sentence lede only when the title does not explain the page.
- Desktop navigation is words only. Phones get five labelled tabs for daily use;
  Schedule Engine sits in the account menu there and is linked from Today.
- What the student came for goes first. Prompts and tips come after it.
- On a phone, Today and My schedule each show all nine periods without scrolling
  (390×844). Check that when adding anything above the list.
- Side by side, A and B days are two small tables, each with its own numbers.
- Group content with `.section` + `.section-header` (an `h2`, optional count
  and actions). Use `.list` / `.list-row` for collections. Reach for
  `.panel` (a bordered box) only when the box itself means something.
- Touch targets are at least 44×44px. Body text is never below 16px in inputs
  (prevents iOS zoom).

## Components

Shared React primitives live in `src/components/ui/`:

- `PageHeader` — page title, lede, actions, optional back link.
- `Dialog` — portal + focus trap + Escape via `useDialogAccessibility`.
  Becomes a bottom sheet under 640px. Use `role="alertdialog"` with the
  warning as `description` for destructive confirmations, and
  `returnFocusRef` when the control that opened it disappears (for example a
  menu item). Focus otherwise returns to the opener, or to the page content.
- `SegmentedControl` — radio-group semantics for 2–4 mutually exclusive views
  (semester, A/B day, campus, classmates/all). Plain words, the chosen one
  underlined.
- `EmptyState` — icon, one sentence of direction, one action.
- `Spinner`, `Skeleton` — loading.
- `ToastProvider` / `useToast()` — transient confirmations ("Link copied").
  Errors that need fixing stay inline next to the thing that failed.

Shared CSS classes (`src/styles/components.css`):

- Buttons: `.button` + `.button-primary` | `.button-secondary` | `.button-ghost`
  | `.button-danger`; sizes `.button-sm`, `.button-block`; `.icon-button`.
- Forms: `.field` (label, control, `.field-help`, `.form-error`),
  `.checkbox-row`, `.search-input`, `.form-actions`.
- Status: `.badge` (+ `.badge-gold`, `.badge-danger`, `.badge-success`),
  `.chip` (period/day facts), `.notice` (+ `-info`, `-warning`, `-danger`,
  `-success`).
- Structure: `.section`, `.section-header`, `.list`, `.list-row`, `.panel`,
  `.empty-state`, `.period-numeral`, `.numeric`, `.muted`, `.sr-only`.

## Accessibility floor

- Every interactive element is reachable by keyboard and shows the shared
  focus ring.
- Dialogs trap focus, close on Escape, and return focus to their trigger.
- Live regions: countdown text is not announced every second; status changes
  (copied, saved, errors) are.
- Color is never the only signal: the current period also says "Now", A/B days
  are named, errors have text.
- Target WCAG 2.2 AA contrast in both themes.

## CSS organization

```
src/styles/
  tokens.css        design tokens, light + dark themes
  base.css          reset, typography, focus, reduced motion
  components.css    shared primitives listed above
  shell.css         sidebar, top bar, tab bar, footer, now widget
  features/*.css    one file per feature area (home, schedule, classes, …)
```

`src/styles/index.css` imports them in that order. Feature files only style
their own feature's class names, prefixed by area (`.home-…`, `.schedule-…`,
`.classes-…`, `.admin-…`) to avoid collisions.

## Screens

Reference screenshots (demo data, Friday, October 16 at 9:30 AM, during period 3):

| | |
| --- | --- |
| ![Today, balanced](screens/today-balanced.png) | ![Today, bell schedule first](screens/today-bell-focused.png) |
| Today with the *balanced* layout | Today with the administrator's *bell schedule first* layout |
| ![Today, signed out](screens/today-balanced-guest.png) | ![My schedule](screens/my-schedule.png) |
| Today, signed out | My schedule: each day has its own numbers and bell times, and the live tile sits beside today's class |
| ![Bell schedule, dark theme](screens/bell-schedule-dark.png) | ![Administration, Issues](screens/admin-issues.png) |
| Bell schedule in the dark theme | Administration, Issues (see `docs/observability.md`) |

![Phones](screens/phones.png)

Phones: the whole day on Today, bell times on My schedule, and the day line under
the top bar everywhere else.
