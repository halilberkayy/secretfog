# secretfog design

## Direction
- Mode: Persuade (project site), one page, ends on the install command.
- Palette: cool charcoal stage #121517, surface #1a1e21, line #2a3034, text #e6ebe8, muted #a3ada8; one accent "fog mint" #8fdcc0 used only for tags and the primary action; coral #ff9b8a only for refused commands.
- Type: Geologica (display, 600-700), Geologica body, JetBrains Mono for transcripts, tags and commands.
- Layout: "the transcript is the product": hero headline left, a Claude Code transcript right with a Without / With secretfog toggle where the key turns into a tag; then the refused exfiltration, how it works in three steps, commands, detection, honest limits, FAQ.
- Motion: one moment, the key blurring into its tag when the toggle flips (180 ms), off under prefers-reduced-motion.
- Imagery: no illustrations; real transcript text from the README only. Logo: guillemets « » around a dot, mint on charcoal.
- Shape: 10px radius on panels and buttons, 999px only on the toggle.
- Signature: the before/after transcript toggle.

## Lint waivers
- impeccable `overused-font` does not apply (Geologica); `flat-type-hierarchy` reads unresolved `clamp()` sizes; `cramped-padding` on full-bleed sections is a static-analysis false positive (inset comes from `.wrap`), checked in screenshots at 1440, 768 and 390px.
