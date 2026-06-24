# Bot Mascot Style

Default mascot: Raptor, a friendly general-purpose community manager bot.

## Visual Direction

- Paperlike sticker illustration, not photorealistic.
- Friendly velociraptor-inspired character, never scary or aggressive.
- Teal body, lime details, warm yellow accents, soft charcoal headset/linework.
- Layered paper cutout shapes with visible soft paper texture.
- Bold white sticker border.
- Warm neutral paper background.
- Readable at Telegram message size and profile/avatar size.
- No brand marks, no PetMed references, no medical symbols, no text.

## States

- `raptor-approved-waiting.png`: calm and hopeful, reading a newspaper while waiting for publish status.
- `raptor-edit.png`: focused and friendly, writing on a front-facing notepad with top binding visible.
- `raptor-success.png`: happy, celebrating, checkmark, confetti.
- `raptor-failure.png`: sad/apologetic face, red X symbol.
- `raptor-rejected.png`: gentle rejection, red stop/X card, sympathetic expression.
- `raptor-retry.png`: determined retry state, refresh badge and small tool.
- `raptor-scouting.png`: scouting timeline posts, front-facing feed paper with top header and magnifying glass.
- `raptor-suggest.png`: idea/suggestion state, lightbulb and optimistic expression.

## Replacement Guidance

Anyone using Social Manager can replace the mascot by setting paths in
`config/constraints.yml`:

```yaml
bot_mascot:
  enabled: true
  success_image_path: config/bot-mascot/my-success.png
  failure_image_path: config/bot-mascot/my-failure.png
  approved_image_path: config/bot-mascot/my-approved-waiting.png
  rejected_image_path: config/bot-mascot/my-rejected.png
  edit_image_path: config/bot-mascot/my-edit.png
  suggest_image_path: config/bot-mascot/my-suggest.png
  retry_image_path: config/bot-mascot/my-retry.png
  scout_image_path: config/bot-mascot/my-scout.png
```

Paths can be absolute inside the container or relative to `/app`. For Docker,
placing custom images under `config/bot-mascot/` works because `config/` is
mounted into the app container.
