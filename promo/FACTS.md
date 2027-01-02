# video-qa-mcp Flagship Promo Facts Table

All numeric claims displayed in visuals, captions, and voiceover are verified against the repository (`v0.6.0`).

- Release version: `0.6.0`, `v0.6.0`, `0.5.0`, `v0.5.0`, `0.5`, `v0.5`
- Previous release: `0.3.0`, `v0.3.0`, `0.4.0`, `v0.4.0`, `0.5.0`, `v0.5.0`
- MCP tools count: `12` tools (up from `5` in v0.3.0; `+7` new tools)
- Third-party npm runtime dependencies: `0`
- Node.js minimum version: `20` (`Node.js >= 20`)
- Test suites passing: `17` (`17/17`, up from `15` in v0.5.0)
- Supported major video engines: `5` (Remotion, HyperFrames, raea, Manim, ai-anim)
- Supported caption formats: `8` formats
- Speech frequency band: `300` Hz to `3400` Hz (`300-3400Hz`)
- Opening hook window: `0` to `3` seconds (`0-3s`, `3s`), payoff target `1.0` second (`1.0s`)
- Opening mobile legibility probe (v0.6.0): `960x540` raster at `3` fps, `2.5%` minimum text height (`minTextPct`), `4` small-line trigger, `10` max simultaneous text lines (`maxTextLines`)
- Real audit of the previous v0.5.0 promo master (`promo/feedback/2026-12-31-opening-swipe.json`): v0.5.0 `hookScore` `100` -> v0.6.0 `hookScore` `75`, caught `19` tiny/stacked text lines (smallest `1.3%`). The viewer reported wanting to swipe during the opening. The feedback does not specify an exact time.
- Attention stimulus valley limit: `2` seconds (`2.0s`)
- Static ending tail limit: `1.5` seconds (`1.5s`)
- Cover feed audit width: `240` px (`240px`), phone-feed blind strip width `360` px (`360px`)
- Aspect ratios: `16:9`, `4:3`, `9:16` (`4`, `3`, `9`, `16`)
- Video master specs: `1920x1080`, `1080p`, `30` fps, `40` seconds (`40.0s`), `120` BPM, drop at frame `480`
- Platform target loudness: `-14` LUFS (`2.5` LU tolerance)
- Quick setup time: `10` seconds
- Blind review stages: `2` stages, `12` contact-sheet panels, `6` phone-feed 0-3s frames
- Demo scores & illustrative metrics:
  - Draft vs fixed comparison example: `38`, `64`, `75`, `92`, `94`, `96`, `100`, `+30`
  - Opening demo failure metrics: `2.6s`, `3.2s`
  - Beat alignment demo offset: `+118` ms, `0` ms, `-4` frames
  - Fact hallucination caught demo: `99%` -> `70%`
  - Frame counter & timecodes: `0.0s`, `1.0s`, `2.0s`, `3.0s`, `16.0s`, `40.0s`
