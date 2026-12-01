---
name: m4code
description: A monochrome control specimen built from m4code's native DARK theme, where four harness colors are the only hue.
colors:
  obsidian-ground: "#121212"
  inset-bay: "#101010"
  control-rail: "#141414"
  card-slate: "#161616"
  control-graphite: "#1a1a1a"
  selected-graphite: "#1e1e1e"
  control-hover: "#262626"
  input-track: "#2c2c2c"
  selection-graphite: "#383838"
  hairline: "#242424"
  hairline-strong: "#282828"
  focus-ring-gray: "#444444"
  ink: "#f0f0f0"
  muted-ink: "#8e8e8e"
  subtle-ink: "#5e5e5e"
  signal-white: "#ffffff"
  signal-white-hover: "#dcdcdc"
  claude-clay: "#d97757"
  codex-sky: "#61afef"
  opencode-bone: "#f0f0f0"
  antigravity-orchid: "#c678dd"
  diff-add-moss: "#16301e"
  review-tint: "#121a14"
  diff-add-sage: "#7fb069"
  diff-del-coral: "#e06c75"
typography:
  display:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(42px, 3.68vw, 53px)"
    fontWeight: 600
    lineHeight: 1.09
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(30px, 2.5vw, 36px)"
    fontWeight: 600
    lineHeight: 1.12
    letterSpacing: "-0.03em"
  title:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "19px"
    fontWeight: 600
    lineHeight: "26px"
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.55
  body-small:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14.5px"
    fontWeight: 400
    lineHeight: "22px"
  label:
    fontFamily: "Schibsted Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: "18px"
    letterSpacing: "0.12em"
  mono:
    fontFamily: "JetBrains Mono Variable, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: "18px"
    letterSpacing: "0.02em"
    fontFeature: "tnum"
rounded:
  sm: "4px"
  md: "6px"
  lg: "8px"
  full: "9999px"
spacing:
  xs: "6px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "40px"
  gutter: "clamp(20px, 2.78vw, 40px)"
  band: "88px"
components:
  button-primary:
    backgroundColor: "{colors.signal-white}"
    textColor: "{colors.obsidian-ground}"
    rounded: "{rounded.md}"
    padding: "0 19px"
    height: "39px"
  button-primary-hover:
    backgroundColor: "{colors.signal-white-hover}"
  button-secondary:
    backgroundColor: "{colors.control-graphite}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 19px"
    height: "39px"
  button-secondary-hover:
    backgroundColor: "{colors.control-hover}"
  button-outline:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 14px"
    height: "32px"
  button-outline-hover:
    backgroundColor: "{colors.control-graphite}"
  harness-tile:
    backgroundColor: "{colors.control-graphite}"
    textColor: "{colors.muted-ink}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "52px"
  harness-tile-selected:
    backgroundColor: "{colors.selected-graphite}"
  permission-segment:
    backgroundColor: "{colors.control-graphite}"
    textColor: "{colors.muted-ink}"
    rounded: "{rounded.md}"
    padding: "0 6px"
    height: "31px"
  permission-segment-selected:
    backgroundColor: "{colors.selected-graphite}"
    textColor: "{colors.signal-white}"
  keyboard-chip:
    backgroundColor: "{colors.control-graphite}"
    textColor: "{colors.ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.sm}"
    padding: "1px 8px"
  readout-chip:
    backgroundColor: "transparent"
    textColor: "{colors.muted-ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.sm}"
    padding: "1px 8px"
  workspace-tab:
    backgroundColor: "{colors.control-graphite}"
    textColor: "{colors.muted-ink}"
    rounded: "{rounded.md}"
    padding: "0 13px"
    height: "32px"
  workspace-tab-selected:
    backgroundColor: "{colors.selected-graphite}"
    textColor: "{colors.signal-white}"
  message-card:
    backgroundColor: "{colors.card-slate}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "19px 20px 20px"
  review-bar:
    backgroundColor: "{colors.review-tint}"
    textColor: "{colors.muted-ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.md}"
    padding: "9px 16px"
  header-bar:
    backgroundColor: "{colors.obsidian-ground}"
    textColor: "{colors.muted-ink}"
    height: "58px"
---

# Design System: m4code

## Overview

**Creative North Star: "The Obsidian Control Specimen"**

The site is a type-foundry specimen board rebuilt in the desktop app's own dark theme. Every surface is a matte near-black plate separated from its neighbors by a single gray hairline, and the page reads as a set of ruled columns and bands rather than floating cards. The palette, the radii and the selected-state treatment come straight from the native `DARK` theme in `src/panels/theme.rs`, so the website and the app look like the same object.

Density is high but calm. Columns are fixed and partitioned edge to edge; text sits in narrow measures inside generous band padding. The specimen is interactive: controls in the right rail (harness tiles, a threshold slider, a permission selector) change the live thread in the center bay. Interaction is the ornament. There is no gradient, glow, glass or decorative illustration.

Color is earned by meaning. The system is monochrome from ground to ink, pure white is reserved for the active primary control, and the four harness colors appear only where a specific agent is speaking or selected. Diff green and red appear only on real change counts.

**Key Characteristics:**
- Matte obsidian surfaces in five close steps, from the inset bay (#101010) up to the hover graphite (#262626).
- One-pixel hairlines as the only structural device; no shadows on surfaces.
- Pure white reserved for the primary call to action, the slider fill and the focus outline.
- Harness hues used as data, never as decoration.
- A grotesk for prose and a monospace for every readout, shortcut and status line.
- One authored motion: a handoff landing in the thread.

## Colors

A near-black monochrome built in tight value steps, with four semantic harness hues and two diff hues kept for live data.

### Primary
- **Signal White** (#ffffff): The single loudest value on the page. Fills the primary download button, the slider's filled track and thumb, the compaction tick and the 2px focus outline. Never used for body text or large fills.
- **Signal White Hover** (#dcdcdc): The pressed-down state of the primary button.

### Secondary
- **Claude Clay** (#d97757): Claude Code's harness color, and the default page accent that tints the status dot before any control is touched.
- **Codex Sky** (#61afef): Codex's harness color.
- **OpenCode Bone** (#f0f0f0): OpenCode's harness color. It deliberately matches primary ink, because OpenCode's mark is monochrome.
- **Antigravity Orchid** (#c678dd): Google Antigravity's harness color.

These four drive a per-element harness variable: the speaker name and dot in a message card, the name inside a harness tile, and the logo glyph in the agents table.

### Tertiary
- **Diff Add Sage** (#7fb069): Added-line counts and the review bar's action text.
- **Diff Del Coral** (#e06c75): Removed-line counts.
- **Diff Add Moss** (#16301e): The review bar's border; the app's added-line background.
- **Review Tint** (#121a14): The barely-green ground of the review bar, one notch off obsidian.

### Neutral
- **Obsidian Ground** (#121212): Page background, header bar and the app's main background.
- **Inset Bay** (#101010): The recessed center column holding the live thread, and the screenshot plate's backing.
- **Control Rail** (#141414): The right-hand controls column and the terms aside. Web-only, a half step above ground.
- **Card Slate** (#161616): Message cards in the thread.
- **Control Graphite** (#1a1a1a): Resting fill for buttons, tiles, segments, tabs, key chips and logo wells.
- **Selected Graphite** (#1e1e1e): Fill of a checked tile, segment or selected tab.
- **Control Hover** (#262626): Secondary button hover fill.
- **Input Track** (#2c2c2c): Empty slider track and scrollbar thumb.
- **Selection Graphite** (#383838): Text selection highlight.
- **Hairline** (#242424): Every structural divider: header rule, column partitions, band rules, table rows, card borders.
- **Hairline Strong** (#282828): Borders of interactive controls, one step brighter than structure.
- **Focus Ring Gray** (#444444): Hover border on controls.
- **Ink** (#f0f0f0): Headings, body copy in cards, selected borders.
- **Muted Ink** (#8e8e8e): Leads, descriptions, table cells, nav links, readouts. Most paragraph text on the page is muted.
- **Subtle Ink** (#5e5e5e): Link underlines, status separators, the outline button's border.

### Named Rules
**The Earned Hue Rule.** A harness color appears only when it identifies a specific agent in live data: a speaker, a selected tile, a logo. If removing the color would not lose information, it should not be there.

**The White Is A Verb Rule.** Pure white (#ffffff) marks the thing you can act on now: the primary button, the slider value, the focus outline. Text never uses it except the label of a selected control.

**The Half-Step Rule.** Surfaces differ by two to four hex points of gray (#101010, #121212, #141414, #161616, #1a1a1a). Depth comes from these half steps plus a hairline, never from a big jump in value.

## Typography

**Display Font:** Schibsted Grotesk Variable (with ui-sans-serif, system-ui)
**Body Font:** Schibsted Grotesk Variable (with ui-sans-serif, system-ui)
**Label/Mono Font:** JetBrains Mono Variable (with ui-monospace, SF Mono, Menlo)

**Character:** A compact newspaper grotesk set tight at display sizes, paired with a coding monospace that carries every machine fact: shortcuts, CLI names, token counts, file paths and status lines. The pairing reads like a specimen sheet annotated by a terminal.

### Hierarchy
- **Display** (600, clamp(42px, 3.68vw, 53px), 1.09): The hero headline only, broken into two stacked lines. Tracked in hard at -0.04em.
- **Headline** (600, clamp(30px, 2.5vw, 36px), 1.12): Band headings in the left column, tracked -0.03em.
- **Title** (600, 19px, 26px): Sub-section heads inside split and matrix bands. Shortcut-strip heads drop to 16.5px.
- **Body** (400, 16px, 1.55): Base text. The hero lead runs at 16.5px/25px in muted ink, capped at 34ch.
- **Body Small** (400, 14.5px, 22px): Most supporting prose: band descriptions, table cells, rule lists, captions. Measures cap between 36ch and 72ch.
- **Label** (600, 11.5px, 0.12em, uppercase): The rail title only. Field labels inside the rail stay sentence case at 14px/500.
- **Mono** (400, 12.5px, 18px, 0.02em): Status lines, message headers, review and handoff bars, key chips. Readout chips and field readouts drop to 12px. Ligatures off, tabular figures on.

### Named Rules
**The Machine Facts Rule.** Anything a user could type, see in a terminal or count (a shortcut, a CLI name, a ref path, a token count) is set in the monospace. Prose about it stays in the grotesk.

**The One Uppercase Rule.** Uppercase tracking appears once per view, on the rail title. Everything else is sentence case.

## Layout

The page is a column system lifted from the app's three-pane window. The first viewport is a three-column stage: an intro column (clamp(340px, 29.17vw, 420px)), a flexible center bay, and a controls rail (clamp(290px, 23.61vw, 340px)), separated by 1px hairlines and filling the screen below a 58px sticky header. A four-cell shortcut strip (177px tall) closes the first viewport edge to edge.

Below the fold, every band reuses the intro column width: a sticky heading column on the left, content on the right, a hairline between them and a hairline under each band. Content inside bands is ruled, not boxed: definition lists, tables and rule lists are separated by hairlines with 13–20px vertical padding. Split bands use two equal columns; the workspace matrix uses three.

Horizontal padding follows a fluid gutter (clamp(20px, 2.78vw, 40px)). Bands breathe at 88px top and bottom; first-viewport intro padding is 88px top, 46px bottom. Gaps inside components run on an 8px base (6, 8, 12, 16, 24).

Responsive behavior: below 1200px the stage becomes intro and rail on top with the bay full width beneath, the shortcut strip becomes 2×2 and split bands stack. Below 1000px nav links hide (the download button stays) and bands stack heading over body. Below 760px everything is one column, ordered intro, rail, bay, and the agents table turns into labeled blocks.

## Elevation & Depth

The system is flat. Depth comes from tonal half steps and hairlines: the center bay sinks to #101010 below the #121212 ground, the rail rises to #141414, and message cards sit at #161616 inside the bay. There are no surface shadows. The only shadow in the system is the small drop under the slider thumb (0 1px 3px rgb(0 0 0 / 0.5)), which makes a 13px white disc read as grabbable.

### Shadow Vocabulary
- **Thumb lift** (`box-shadow: 0 1px 3px rgb(0 0 0 / 0.5)`): The range slider thumb only.

### Named Rules
**The Hairline Partition Rule.** Regions are divided by a 1px #242424 rule, never by a gap, a shadow or a background card. If two regions need separating, draw the line.

**The No-Glow Rule.** No surface casts a shadow, no accent emits a glow, no panel is translucent. A flat obsidian plate with a hairline edge is the whole material.

## Shapes

Corners are small and consistent with the app. Key chips and readout chips use 4px; buttons, tiles, segments, tabs and bars use 6px; message cards, the screenshot plate and the terms aside use 8px, matching the app's panel radius. Status dots are full circles at 7px. Structural regions (columns, bands, the shortcut strip) are square and edge to edge: only components round off, never layout.

Borders are always 1px. Interactive controls carry a slightly brighter border (#282828) than structure (#242424); selection is signaled by switching that border to ink, not by thickening it.

**The Square Frame Rule.** Layout regions have no radius and touch the viewport edges. Rounding belongs to things you can click or read as a unit.

## Components

### Buttons
Quiet, compact, desktop-native.
- **Shape:** gently rounded (6px), 39px tall, 15px/500 label, 8px icon gap with 15px stroke icons.
- **Primary:** Signal White fill with obsidian label. Used for Download only: the hero call to action and the three platform rows.
- **Hover / Focus:** primary dims to #dcdcdc; secondary fills to #262626 and its border brightens to #444444. Focus is a 2px white outline at 2px offset. Transitions are 160ms on the expo-out curve.
- **Secondary:** Control Graphite fill, ink label, Hairline Strong border. For GitHub and "all files" links beside a primary.
- **Outline:** transparent, 32px tall, 14px label, Subtle Ink border. Lives in the header as the persistent download link with a trailing arrow; on hover it takes the graphite fill and a Muted Ink border.

### Chips
- **Keyboard chip:** monospace 12.5px ink on Control Graphite, Hairline Strong border, 4px radius, 1px × 8px padding. Marks a real shortcut, inline or as the head of a shortcut cell.
- **Readout chip:** the same silhouette without fill and in muted 12px mono. Labels a mechanism (a ref path, an LSP binary) at the foot of a matrix cell. Not interactive.

### Cards / Containers
- **Corner Style:** 8px.
- **Background:** Card Slate inside the Inset Bay.
- **Shadow Strategy:** none; see Elevation & Depth.
- **Border:** 1px Hairline.
- **Internal Padding:** 19px top, 20px sides and bottom.
- **Message card:** a monospace header row (harness dot and speaker name in the harness color on the left, muted meta on the right) over 15px/22px ink body copy. The first card carries a 2px context meter along its bottom edge: a muted fill to the used share and a white tick at the compaction threshold; when the threshold is crossed the fill turns white.

### Inputs / Fields
- **Harness tile:** 52px tall, 6px radius, Control Graphite with Hairline Strong border, harness name in its color at 13.5px over a muted 11.5px mono CLI name. Hover brightens the border to #444444; checked switches the border to ink and the fill to Selected Graphite. Laid out 2×2 with 8–9px gaps.
- **Permission segments:** three equal 31px cells (Read-only, Auto, Full Access) with 8px gaps, muted 13px labels. Hover turns label and border lighter; selected takes an ink border, white label and Selected Graphite fill.
- **Threshold slider:** 3px track with a white fill to the value over Input Track gray, a 13px white thumb, and the value read out in muted mono beside the field label.
- **Focus:** checked tiles and segments show the same 2px white outline at 2px offset as every other control.

### Navigation
- **Header bar:** 58px, sticky, on Obsidian Ground with a hairline beneath. Brand mark (22px icon, 16px/600 wordmark, muted 13.5px tagline) on the left; muted 14.5px links with 28px gaps and the outline download button on the right. Links brighten to ink on hover with no underline.
- **Workspace tabs:** a wrapping row of 32px tabs (6px radius) above the screenshot plate, muted 13.5px labels on Control Graphite. Selected takes the ink border, white label and Selected Graphite fill. Arrow keys, Home and End move between tabs.
- **Inline links:** inherit the text color with a 1px Subtle Ink underline offset 0.24em; the underline brightens to ink on hover.

### Handoff and Review Bars
Thin 6px-radius strips between message cards, set in 12.5px mono with a bold ink label ("Handoff", "Review changes") followed by muted detail. The review bar is the only tinted container: a Review Tint ground with a Diff Add Moss border and sage action text, carrying the add and remove counts. When the active harness changes, the handoff bar wipes in left to right over 520ms while the cards around it settle from a 3px blur and 4px offset over 380ms. That is the page's one authored motion; reduced-motion users get instant swaps.

### Shortcut Strip
Four equal cells partitioned by hairlines, each a keyboard chip over a 16.5px title and a muted 13.5px description capped at 38ch. It is the hinge between the first viewport and the bands, and the canonical place shortcuts are introduced.

## Do's and Don'ts

### Do:
- **Do** build every surface from the five obsidian steps (#101010 to #1a1a1a) and separate regions with a 1px #242424 hairline.
- **Do** reserve #ffffff for the primary button, the slider fill and thumb, the compaction tick and the focus outline.
- **Do** color a harness name, dot or logo with its harness hue (#d97757, #61afef, #f0f0f0, #c678dd) and nothing else.
- **Do** show selection by switching a control's border to ink (#f0f0f0) and its fill to #1e1e1e.
- **Do** set shortcuts, CLI names, paths, refs and counts in JetBrains Mono with tabular figures.
- **Do** keep prose in muted ink (#8e8e8e) and cap measures between 34ch and 72ch.
- **Do** use the 160ms expo-out curve (cubic-bezier(0.16, 1, 0.3, 1)) for hover and selection changes, and honor reduced motion.

### Don't:
- **Don't** add drop shadows, glows, gradients, glass or translucency to surfaces.
- **Don't** use a harness color for a heading, a background wash, a border or decoration.
- **Don't** wrap band content in cards; rule it with hairlines instead.
- **Don't** round layout regions or inset them from the viewport edge.
- **Don't** add a second accent color or brighten the neutrals beyond the theme's values.
- **Don't** introduce more than one authored animation per view; state changes are color and border transitions only.
- **Don't** use uppercase tracking outside the rail title.
