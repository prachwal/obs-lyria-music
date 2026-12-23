# OBS Lyria Music

Integracja OBS Studio z Google Lyria 4: komenda na czacie Twitch uruchamia generowanie oryginalnej piosenki, a po otrzymaniu i walidacji pliku OBS automatycznie odtwarza utwór na streamie.

**Status: faza projektowa; brak działającej implementacji.**

## Przykłady
- `!song polska rockowa piosenka o przegranym bossie` — oryginalny utwór z wokalem.
- `!instrumental spokojne jazzowe tło` — muzyka bez wokalu.
- `!music status`, `!music skip`, `!music stop` — sterowanie.

## Architektura
Agent lokalny Windows 11 / Node.js + TypeScript, Twitch EventSub WebSocket i OBS WebSocket 5. Google Gemini Developer API / Lyria 4, domyślnie 90 sekund. SQLite i lokalny katalog audio, MCP-first, testy offline. Bez konieczności hostowania OBS w chmurze.

## Dokumentacja
- [Plan implementacji](docs/PLAN.md)
- [Research i źródła](docs/RESEARCH.md)
- [Konfiguracja](docs/SETUP.md), [env](.env.example), [config](config.example.json)
- [Backlog](docs/TASKS.md) / [GitHub Issues](../../issues)

Nie umieszczaj kluczy API, tokenów ani nagrań w repozytorium. Mock i blokada płatnych operacji są domyślną konfiguracją projektową.

**Warunek live:** wykorzystanie uprawnionych kredytów Gen AI & Cloud Google Developer Program przez Gemini API; właściwy klucz wyłącznie w lokalnym sekret store/.env. [Obowiązkowy preflight #13](https://github.com/prachwal/obs-lyria-music/issues/13) przed pierwszym prawdziwym requestem, brak zweryfikowanego finansowania = mock/wstrzymanie.
