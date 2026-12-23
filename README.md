# OBS Lyria Music

Planowana integracja OBS Studio z Google Lyria 4: komenda na czacie Twitch uruchamia generowanie oryginalnej piosenki, a po otrzymaniu i walidacji pliku OBS automatycznie odtwarza utwór na streamie.

**Status:** faza projektowa; brak działającej implementacji.

## MVP
- `!song polska rockowa piosenka o przegranym bossie` — oryginalny utwór z wokalem.
- `!instrumental spokojne jazzowe tło` — muzyka bez wokalu.
- `!music status`, `!music skip`, `!music stop` — operator.
- Lokalny agent Windows 11 / Node.js + TypeScript, Twitch EventSub WebSocket i OBS WebSocket 5.
- Google Gemini Developer API / Lyria 4, domyślnie 90 sekund.
- Kolejka, kontrola kosztów, diagnostyka, mocki, testy i MCP-first.

Dokumentacja i zadania: [Issues](../../issues). Nie umieszczaj kluczy API, tokenów ani nagrań w repozytorium.
