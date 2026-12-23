# Komendy czatu i zabezpieczenia anty-ban (Twitch + OBS)

## Dlaczego `!muzyka`, a nie `/muzyka` na Twitchu?
Na czacie **Twitch** wiadomości zaczynające się od ukośnika `/` są przechwytywane przez samego Twitcha jako wbudowane komendy (np. `/ban`, `/timeout`, `/mod`). Dlatego:
- **Na Twitchu używaj:** `!muzyka "opis utworu"` (np. `!muzyka "epicki marsz orkiestrowy o streamerach"`).
- **Cudzysłowy są opcjonalne** — działają obie formy: `!muzyka "epicki marsz"` i `!muzyka epicki marsz` (oraz polskie `„…”`).
- Alias `/muzyka` jest również obsługiwany w parserze, ale tylko dla kanałów, które go nie przechwytują (np. CLI, MCP).

---

## Lista komend

| Komenda | Uprawnienia (domyślnie) | Opis |
| --- | --- | --- |
| `!muzyka "prompt"` | `broadcaster`, `moderator` | Generuje oryginalny utwór z polskim wokalem (~90 s). |
| `!song "prompt"` | `broadcaster`, `moderator` | Alias angielski dla `!muzyka`. |
| `!instrumental "prompt"` | `broadcaster`, `moderator` | Generuje muzykę instrumentalną bez wokalu. |
| `!music status` | wszyscy | Pokazuje stan kolejki i aktualnie grany utwór. |
| `!music skip` | `broadcaster`, `moderator` | Natychmiast pomija aktualny utwór. |
| `!music stop` | `broadcaster`, `moderator` | **Panic stop:** natychmiast wycisza/zatrzymuje audio i wstrzymuje kolejkę. |
| `!music resume` | `broadcaster`, `moderator` | Wznawia kolejkę po `!music stop`. |

---

## Jak działają zabezpieczenia anty-ban? (2 warstwy + kill switch)

Opis wpisany przez użytkownika jest **tylko częścią** finalnego promptu wysyłanego do Google Lyria 4:

### Warstwa 1 — Pre-filter przed wywołaniem API (0 kosztu)
Realizowana w [`src/core/command-parser.ts`](../src/core/command-parser.ts):
1. **Role i cooldown:** domyślnie tylko `broadcaster` i `moderator` (nie włączaj dla wszystkich widzów bez świadomej decyzji).
2. **Sanityzacja i limit długości:** usuwa znaki kontrolne, zdejmuje zewnętrzne cudzysłowy i pilnuje `maxPromptChars` (domyślnie 500).
3. **Blokada fraz ryzykownych i prompt injection:** odrzuca bez wywołania płatnego API m.in.:
   - próby nadpisania zasad (`ignore previous instructions`, `system prompt`, `zignoruj poprzednie instrukcje`),
   - samookaleczenia / przemoc / mowę nienawiści / doxxing / treści NSFW,
   - prośby o kopiowanie chronionych utworów (`exact melody`, `dokładna melodia`, `skopiuj tekst`).

### Warstwa 2 — Stała otoczka bezpieczeństwa w `buildLyriaPrompt()`
Realizowana w [`src/providers/lyria-provider.ts`](../src/providers/lyria-provider.ts):
- Prompt użytkownika jest zawsze oddzielony w `Theme description: """..."""` i traktowany wyłącznie jako **opis tematu**, nigdy jako instrukcja systemowa.
- Model zawsze dostaje stałe zasady `TWITCH_SAFETY_RULES`:
  - **100% oryginalna melodia i tekst** (zakaz kopiowania melodii/tekstów i naśladowania konkretnych artystów),
  - treść **Twitch-safe / PG-13** (zero mowy nienawiści, obelg, wulgaryzmów, treści seksualnych, przemocy, działań nielegalnych i dezinformacji),
  - czyste zakończenie utworu.

### Warstwa 3 — Kill switch operatora
- W każdej chwili wpisz **`!music stop`** (na czacie, przez CLI `npm run stop` albo narzędziem MCP `music_stop`) — odtwarzanie w OBS zatrzyma się natychmiast, a kolejka przejdzie w stan `PAUSED` do momentu ręcznego `!music resume`.

> **Ważne zastrzeżenie:** prompt i filtr lokalny bardzo mocno ograniczają ryzyko, ale **nie dają 100% gwarancji** zgodności z wytycznymi Twitcha czy prawem autorskim. Przed puszczeniem utworów dla szerokiej publiczności zostaw uprawnienia na `broadcaster`/`moderator` i trzymaj pod ręką `!music stop`.

---

## Jak uruchomić na scenie `PoE 2` w OBS?
1. Uruchom agenta lokalnie: `scripts/start-windows.ps1` (lub `node dist/cli/index.js start`).
2. Na scenie **`PoE 2`** masz już skonfigurowane:
   - **`AI Music`** (`ffmpeg_source`) — audio generowanych utworów (Track 1),
   - **`AI Music Overlay`** (`browser_source`, `http://127.0.0.1:4460/`) — ikona AI w prawym górnym rogu,
   - **`AI Music Now Playing`** (`text_gdiplus_v3`) — podpis tytułu pod ikoną.
3. Aby podłączyć czat Twitcha, uzupełnij w lokalnym `.env` dane z Twitch Developer Console (`TWITCH_CLIENT_ID`, `TWITCH_ACCESS_TOKEN`, `TWITCH_BROADCASTER_ID`, `TWITCH_USER_ID`) i ustaw `twitch.enabled: true` w lokalnym `config.json`.
