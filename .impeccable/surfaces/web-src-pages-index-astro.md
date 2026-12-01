---
version: 1
slug: "web-src-pages-index-astro"
primary_target: "web/src/pages/index.astro"
related_targets: ["web/src/styles/global.css","web/src/layouts/Layout.astro"]
---

# Surface brief: m4code public website (`web/src/pages/index.astro`)

- **Scope**: Public landing page (`web/src/pages/index.astro`, `web/src/layouts/Layout.astro`, `web/src/styles/global.css`)
- **Mode**: Persuade
- **Audience**: Developers running terminal-based coding agents (Claude Code, Codex, OpenCode, Google Antigravity) across active Git repositories on Windows, macOS, and Linux.
- **Direction**: User-directed distillation of the earlier monochrome control specimen into an ultra-minimal single column. The 3-column specimen stage, harness tiles, threshold slider, permission selector, message cards, handoff and review bars, shortcut strip and outline header button were removed.
- **Superseded comp**: `.impeccable/mocks/decision/r1-challenger-specimen.jpg` (kept for history; the shipped page no longer follows it)

## Direction contract

**THESIS:** m4code is a native Rust + GPUI app that runs Claude Code, Codex, OpenCode and Google Antigravity in one window over ACP, with mid-chat handoff and cross-agent subagents. The page states that in one headline and one paragraph, shows the real app, and lists the facts. It has no demo widgets, cards or decoration.

**OWN-WORLD:** m4code's native `DARK` theme in grayscale: `#121212` ground, `#181818` screenshot plate with a `1px #242424` edge, `1px #222222` list rules, `1px #1e1e1e` header and footer rules, `#f0f0f0` ink, `#8e8e8e` muted prose, `#5e5e5e` link underlines. Pure `#ffffff` fills only the hero Download button, the skip link and the focus outline. The agent colors (`#d97757` Claude, `#61afef` Codex, `#f0f0f0` OpenCode, `#c678dd` Antigravity) fill only the 16px agent marks. Schibsted Grotesk Variable for prose, JetBrains Mono Variable for CLI names, file names, refs and shortcuts.

**STORY:** Visitors read that one native window runs four coding agents on the CLI logins they already have. They flip through five real v0.11.6 screenshots (Session, Review, Editor, GitHub, Harnesses) with a caption for each. They scan a ruled list of the four agents with what each needs. They read six short notes on how it works (in-place handoff, cross-agent subagents, worktrees and snapshot review, the LSP editor, the PTY shell, skills and local privacy). Then they pick a platform in the downloads list, after notes on Antigravity's terms and on what m4code reaches over the network.

**FIRST VIEWPORT:** A plain `56px` header with a `1px #1e1e1e` rule below (20px icon and `m4code` on the left; muted `Agents`, `Download`, `GitHub` links on the right). Below it, in the single 1000px column: the headline `One window. Every coding agent.`, a muted 54ch lead, and an action row with the white `Download v0.11.6` button, an underlined `View on GitHub` link and `Windows · macOS · Linux` in muted mono. The top of the tabbed screenshot frame starts 56px under the actions.

**FORM:** Ultra-minimal single column. One 1000px column with a `clamp(20px, 5vw, 40px)` gutter, `clamp(96px, 12vw, 128px)` section gaps, 1px ruled lists for agents and downloads, a two-column feature grid that is the only split, one bordered screenshot frame, and one 760px breakpoint. Derived by distilling the round 1 specimen challenger (`variable-font-specimen` in m4code's `DARK` palette, `seed:d646317c208cba6e`) at the user's direction.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
