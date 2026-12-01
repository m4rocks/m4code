---
name: m4code
description: A single dark column built from m4code's native DARK theme, where one white button and four agent marks are the only accents.
colors:
  obsidian-ground: "#121212"
  frame-plate: "#181818"
  header-rule: "#1e1e1e"
  hairline: "#222222"
  frame-edge: "#242424"
  hairline-strong: "#262626"
  selection-graphite: "#383838"
  ink: "#f0f0f0"
  muted-ink: "#8e8e8e"
  subtle-ink: "#5e5e5e"
  signal-white: "#ffffff"
  signal-white-hover: "#dcdcdc"
  claude-clay: "#d97757"
  codex-sky: "#61afef"
  opencode-bone: "#f0f0f0"
  antigravity-orchid: "#c678dd"
typography:
  display:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(2.25rem, 5vw, 3.5rem)"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(1.5rem, 2.6vw, 1.875rem)"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.6
  lead:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.6
  body:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.6
  button:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 500
    lineHeight: 1.6
  body-small:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.6
  caption:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.6
  mono:
    fontFamily: "JetBrains Mono Variable, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.6
    fontFeature: "tnum"
rounded:
  sm: "4px"
  md: "6px"
  lg: "10px"
spacing:
  xs: "8px"
  sm: "12px"
  md: "16px"
  row: "18px"
  lg: "24px"
  xl: "32px"
  2xl: "48px"
  gutter: "clamp(20px, 5vw, 40px)"
  section: "clamp(96px, 12vw, 128px)"
components:
  button-primary:
    backgroundColor: "{colors.signal-white}"
    textColor: "{colors.obsidian-ground}"
    typography: "{typography.button}"
    rounded: "{rounded.md}"
    padding: "0 18px"
    height: "40px"
  button-primary-hover:
    backgroundColor: "{colors.signal-white-hover}"
  skip-link:
    backgroundColor: "{colors.signal-white}"
    textColor: "{colors.obsidian-ground}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
  nav:
    backgroundColor: "{colors.obsidian-ground}"
    textColor: "{colors.muted-ink}"
    typography: "{typography.body-small}"
    height: "56px"
  nav-link-hover:
    textColor: "{colors.ink}"
  tab:
    backgroundColor: "transparent"
    textColor: "{colors.muted-ink}"
    typography: "{typography.body-small}"
    padding: "8px 0"
  tab-selected:
    textColor: "{colors.ink}"
  frame:
    backgroundColor: "{colors.frame-plate}"
    rounded: "{rounded.lg}"
    padding: "0"
  agent-row:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    padding: "18px 0"
  dl-row:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    padding: "18px 0"
---

# Design System: m4code

## Overview

**Creative North Star: "The Obsidian Spec Sheet"**

The site is one dark column of text, a screenshot and ruled lists, set in the colors of the desktop app's native `DARK` theme from `src/panels/theme.rs`. The page reads top to bottom like a product spec sheet. A headline, a lead and one download button come first. A tabbed screenshot of the real app follows, then a ruled list of agents, a grid of six short feature notes, and a ruled list of downloads.

Density is low. Content sits in a 1000px column with wide section gaps, and most prose is muted gray. There are no cards, panels, sidebars or interactive demos. The only boxed object on the page is the screenshot frame. Everything else is separated by 1px hairlines or by whitespace.

Color is rare. The page is grayscale. Pure white fills the one download button. The four agent colors appear only on the 16px agent marks in the agents list.

**Key Characteristics:**
- One 1000px column with a fluid gutter, and no multi-column stage.
- A grayscale palette taken from the app's `DARK` theme, with two plate values (#121212 ground, #181818 screenshot frame).
- One white button per page, the hero Download link.
- Agent colors only on the four 16px logo marks.
- Ruled lists with 1px hairlines instead of cards.
- A grotesk for prose and a monospace for CLI names, file names, shortcuts and platform lists.
- One authored motion, a 320ms fade on the screenshot when a tab changes.

## Colors

A near-black grayscale with one white action color and four agent colors used as logo fills.

### Primary
- **Signal White**: The fill of the hero Download button and the skip link, the 2px focus outline, the text caret and the text color of selected text. Never a large fill or a body text color.
- **Signal White Hover**: The hover fill of the primary button.

### Secondary
- **Claude Clay**: The Claude Code mark in the agents list.
- **Codex Sky**: The Codex mark.
- **OpenCode Bone**: The OpenCode mark. It matches ink because OpenCode's mark is monochrome.
- **Antigravity Orchid**: The Google Antigravity mark.

### Neutral
- **Obsidian Ground**: The page background and the browser theme color.
- **Frame Plate**: The background behind the screenshot inside its frame. It is the only raised plate on the page.
- **Header Rule**: The 1px rule under the header and above the footer.
- **Hairline**: The 1px rules above and between rows in the agents and downloads lists.
- **Frame Edge**: The 1px border of the screenshot frame.
- **Hairline Strong**: The scrollbar thumb.
- **Selection Graphite**: The text selection background.
- **Ink**: Headings, agent names, platform names, the selected tab, the first footer link and inline code.
- **Muted Ink**: The lead, section intros, notes, captions, nav links, unselected tabs, feature descriptions and the footer. Most prose on the page is muted.
- **Subtle Ink**: The 1px underline on inline links.

### Named Rules
**The One Button Rule.** The page has one filled button, the hero Download link. Every other action is a text link: View on GitHub, each Download in the downloads list, All release files and the nav.

**The Earned Hue Rule.** An agent color appears only as the fill of that agent's 16px mark. Names, rows, borders and backgrounds stay gray.

## Typography

**Display Font:** Schibsted Grotesk Variable (with ui-sans-serif, system-ui)
**Body Font:** Schibsted Grotesk Variable (with ui-sans-serif, system-ui)
**Label/Mono Font:** JetBrains Mono Variable (with ui-monospace, SF Mono, Menlo)

**Character:** One grotesk carries every heading and paragraph at a few sizes. JetBrains Mono carries the strings a user would type or see on disk, such as CLI names, file names, refs and shortcuts.

### Hierarchy
- **Display**: The hero headline only. Headings use `text-wrap: balance`.
- **Headline**: The section headings for agents, how it works and download.
- **Title**: The six feature headings in the how it works grid.
- **Lead**: The hero paragraph in muted ink, capped at 54ch.
- **Body**: Base text, agent rows and download rows. Section intros run in muted ink at 62ch. Paragraphs use `text-wrap: pretty`.
- **Button**: The primary button label, the hero action row and the links under the downloads list.
- **Body Small**: Nav links, tabs, the screenshot caption and the notes under each list, which cap at 72ch.
- **Caption**: The footer.
- **Mono**: The platform list in the hero. Inline `code` and `kbd` run at 0.86em with ligatures off and tabular figures, in ink in prose and in muted ink inside list rows.

### Named Rules
**The Machine Facts Rule.** A CLI name, file name, ref path, MCP tool name or keyboard shortcut is set in the monospace. Prose about it stays in the grotesk.

**The Muted Prose Rule.** Ink is for headings, names and the current selection. Explanatory text is muted.

## Layout

The page is one column. `.wrap` caps content at 1000px and adds a fluid gutter of clamp(20px, 5vw, 40px) on each side. The header, main and footer all use it.

The header is 56px tall and not sticky. The hero starts clamp(64px, 9vh, 112px) below it. The action row sits 32px under the lead with 12px row and 24px column gaps. The screenshot block starts 56px below the actions. Its frame sits 16px under the tabs and the caption sits 14px under the frame.

Each later section starts a section gap of clamp(96px, 12vw, 128px) below the previous one, and main ends with the same gap. Section intros sit 12px under the heading. Lists start 40px below and notes 32px below.

List rows are CSS grids aligned on the baseline, with 18px vertical padding and 4px row and 24px column gaps. Agent rows use columns of 200px, 170px and 1fr for the name, the requirements and the description. Download rows use 200px, 1fr and auto for the platform, the file name and the link. The how it works section is a two-column grid with 48px row and 64px column gaps, starting 48px under its heading. It is the only place the page splits into columns.

The footer has 32px top and 48px bottom padding. Its links wrap with 8px and 24px gaps, and the disclaimer sits 16px below them at 72ch.

There is one breakpoint, at 760px and below. Agent and download rows collapse to two columns, `1fr auto`. The agent description and the download file name span the full row, and the file name moves under the platform and link. The feature grid becomes one column with 40px gaps. The header nav keeps all three links at every width.

## Elevation & Depth

The page is flat. It has no shadows, gradients, glows or translucency. The screenshot frame is the only object lifted off the ground, and it does that with a #181818 background and a 1px #242424 border. All other separation comes from 1px rules and whitespace.

### Named Rules
**The Hairline Partition Rule.** List rows, the header and the footer are separated by 1px rules. Nothing on the page uses a card or a shadow to separate content.

## Shapes

Corners are small. The screenshot frame uses 10px and clips the image. The primary button and the skip link use 6px. The focus outline uses 4px. List rows, sections, the header and the footer are square and have no side borders. All borders are 1px.

**The One Box Rule.** The screenshot frame is the only bordered box on the page. Lists are ruled lines, not containers.

## Components

### Buttons
- **Shape:** 6px radius, 40px tall, 18px side padding.
- **Primary:** Signal White fill with an Obsidian Ground label at 15px/500. Used once, for the hero Download link.
- **Hover / Focus:** The fill changes to #dcdcdc over 160ms. Focus is the page-wide 2px white outline at 3px offset with a 4px radius.
- **Skip link:** The same white fill at 8px by 12px padding. It sits above the viewport until it gets focus.

### Inline links
Inline links inherit the text color and have a 1px Subtle Ink underline offset 0.25em. On hover the underline changes to ink over 160ms. Nav links, the links under the downloads list and footer links drop the underline and change from muted ink to ink on hover.

### Cards / Containers
- **Corner Style:** 10px.
- **Background:** Frame Plate behind the image.
- **Shadow Strategy:** None.
- **Border:** 1px Frame Edge.
- **Internal Padding:** None. The image fills the frame edge to edge.

The frame holds one screenshot at a time. When a tab changes, the new image fades in from 0.4 opacity over 320ms.

### Navigation
- **Header:** 56px, with a 1px Header Rule below. The brand is a 20px icon and a 600-weight wordmark with a 10px gap. The nav on the right has three 14px muted links (Agents, Download, GitHub) with 24px gaps, which change to ink on hover.
- **Screenshot tabs:** A row of text tabs with 24px gaps that scrolls sideways with no visible scrollbar. Each tab is a 14px label with 8px vertical padding and a transparent 1px bottom border. Unselected tabs are muted and change to ink on hover. The selected tab has an ink label and an ink bottom border. Arrow keys, Home and End move between tabs, and the caption under the frame updates through `aria-live`.

### Agent rows
Each row has a 16px agent mark in its agent color, followed by the name at weight 500. The CLI requirements follow in muted mono, then a one-line muted description.

### Download rows
Each row has the platform name in ink, then the file name in muted mono, then a plain underlined Download link aligned right. Under the list, "All release files" and "Source on GitHub" are 15px muted links with 24px gaps.

## Do's and Don'ts

### Do:
- **Do** keep content in the single 1000px column with the clamp(20px, 5vw, 40px) gutter.
- **Do** separate list rows with a 1px #222222 rule and 18px vertical padding.
- **Do** keep #ffffff for the hero Download button, the skip link, the focus outline and the caret.
- **Do** color an agent mark with its agent color (#d97757, #61afef, #f0f0f0, #c678dd) and nothing else.
- **Do** set CLI names, file names, refs, MCP tool names and shortcuts in JetBrains Mono.
- **Do** keep explanatory prose in #8e8e8e and cap measures at 54ch, 62ch or 72ch.
- **Do** use 160ms on cubic-bezier(0.25, 1, 0.5, 1) for hover and selection changes, and turn off all animation and transitions under reduced motion.

### Don't:
- **Don't** add a second filled button. Secondary actions are text links.
- **Don't** add cards, panels, sidebars or bordered boxes other than the screenshot frame.
- **Don't** add shadows, gradients, glows, glass or translucency.
- **Don't** use an agent color on a name, row, border, heading or background.
- **Don't** add another column layout beyond the how it works grid.
- **Don't** add authored animation beyond the screenshot fade. State changes are color and border transitions only.
