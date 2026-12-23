# Backlog

Kolejność logiczna (numery GitHub mogą być inne):
- [ ] 00/P0 — [Obowiązkowy preflight kredytów Gen AI & Cloud oraz bezpieczne pozyskanie klucza Gemini API](https://github.com/prachwal/obs-lyria-music/issues/13) *(`BillingGuard` credit-only fail-closed zaimplementowany i zweryfikowany testami; preflight `hasGeminiKey: true`, `projectBinding: matched`, `confirmationStatus: valid`. Do zamknięcia po naprawie bypassu i potwierdzeniu rozliczenia kredytów w Cloud Billing.)* **Review P0: guard nie jest egzekwowany na granicy dispatch; blokuje live.**
- [x] 01 — [Projekt i PoC Lyria 4](https://github.com/prachwal/obs-lyria-music/issues/9) *(zweryfikowane live: 3 wygenerowane i zwalidowane 90 s pliki MP3 z `lyria-4` w ~29–35 s każdy; poprawiony schemat REST `steps[type="model_output"].content[type="audio"].data`.)* **PoC funkcjonalny zgłoszony; finansowanie pozostaje nieweryfikowane (#13).**
- [ ] 02 — [Szkielet agenta i walidacja konfiguracji](https://github.com/prachwal/obs-lyria-music/issues/11) *(Node 22 + strict TypeScript + Zod + DI + localhost-only guard + auto-load `.env` + testy unit.)* **Review: P1: zdublowany billing, walidacja i lint; ponownie otwarte.**
- [x] 03 — [Komendy i autoryzacja Twitch](https://github.com/prachwal/obs-lyria-music/issues/1) *(EventSub WS + Helix replies + `!muzyka "prompt"` + cooldown + filtr anty-ban; zweryfikowane live na `maczuga_heraklesa`.)*
- [ ] 04 — [Adapter Google Lyria i pliki audio](https://github.com/prachwal/obs-lyria-music/issues/8) *(adapter REST `v1beta/interactions` bez auto-retry + `TWITCH_SAFETY_RULES` + `LocalAudioStorage` z SHA-256 i atomowym zapisem; testy kontraktowe i live.)* **Review: P0: klasyfikacja kosztu po dispatchu/błędzie audio; ponownie otwarte.**
- [ ] 05 — [Kolejka, trwałość i limity kosztów](https://github.com/prachwal/obs-lyria-music/issues/4) *(`node:sqlite` WAL + transakcyjna deduplikacja + rezerwacje budżetu + `job_events` + testy kontraktowe i live.)* **Review: P0: trwała blokada UNCERTAIN, rezerwacja przy dispatch i współbieżność; ponownie otwarte.**
- [x] 06 — [OBS WebSocket 5 i źródło Media Source](https://github.com/prachwal/obs-lyria-music/issues/12) *(zweryfikowane live na OBS 33.0.3 / WebSocket 5.7.6: `AI Music`, `AI Music Overlay`, `AI Music Now Playing` na `PoE 2`, automatyczne odtwarzanie z agenta TS.)*
- [ ] 07 — [Orkiestracja end-to-end](https://github.com/prachwal/obs-lyria-music/issues/2) *(`MusicService`, maszyna stanów, panic stop, recovery, testy E2E offline oraz pełny przepływ live Twitch → Lyria 4 → SQLite → OBS `PoE 2`.)* **Review: P0: rozdzielenie mock/live per job, guard przy dispatch, panic stop; ponownie otwarte.**
- [ ] 08 — [MCP-first i diagnostyka](https://github.com/prachwal/obs-lyria-music/issues/5) *(serwer MCP stdio z 10 narzędziami + CLI `doctor`/`status`/`skip`/`stop`/`resume`/`mcp`/`overlay`/`start`.)* **Review: P0: bypass mock poprzez MCP/CLI; ponownie otwarte.**
- [ ] 09 — [Bezpieczeństwo, moderacja i streaming](https://github.com/prachwal/obs-lyria-music/issues/6) *(redakcja sekretów/promptów, role/cooldown, filtr anty-ban, `TWITCH_SAFETY_RULES`, panic stop i localhost-only zweryfikowane; do ręcznego przeglądu zasad muzycznych Twitcha.)*
- [ ] 10 — [CI i testy kontraktowe](https://github.com/prachwal/obs-lyria-music/issues/7) *(workflow `.github/workflows/ci.yml` + 9/9 plików, 28/28 testów unit/contract/E2E offline.)* **Review: P1 oraz regresje P0: CI Windows/Linux, lint i testy bypassu; ponownie otwarte.**
- [ ] 11 — [Dystrybucja Windows i instrukcja](https://github.com/prachwal/obs-lyria-music/issues/10) *(`scripts/start-windows.ps1`, `scripts/twitch-oauth.mjs`, `docs/TWITCH_COMMANDS.md` i overlay gotowe; do finalnej dokumentacji pakietowania/instalacji.)*
- [ ] 12 — [Opcjonalny panel i integracja Vercel](https://github.com/prachwal/obs-lyria-music/issues/3) *(post-MVP)*

Dodatek UI/stream:
- [x] Ikona AI (`assets/ai-music-icon.png`) + animowany przezroczysty overlay OBS (`assets/overlay.html` + `OverlayServer` na `http://127.0.0.1:4460/`) zweryfikowane live na transmisji Twitch (`PLAYING`).

Zależności: #13 przed każdym live PoC; 01→04; 02→03/04/05/06; 03–06→07; 07→08/09/10; 08–10→11; 12 post-MVP.


## Review 2026-12-23 — commit [5b18033](https://github.com/prachwal/obs-lyria-music/commit/5b180339037600906859c0537b8442d4da3a878b)

**Status review: CHANGES REQUESTED dla mechanizmu finansowania; nie wykonywać nowych live requestów przed naprawą P0 i rekonsyliacją.** CI push na Ubuntu jest zielone ([run](https://github.com/prachwal/obs-lyria-music/actions/runs/51453682344)), ale nie dowodzi braku bypassu. Analiza statyczna kodu; bez wywołań płatnych.

1. #2, #5: oddziel mock/live per job i egzekwuj guard bezpośrednio przed dispatch. MCP/CLI test-play w config.mode=live nie może wywołać real provider bez jawnej zgody i rezerwacji.
2. #4, #8, #13: atomic claim/rezerwacja, klasyfikacja kosztów, trwała globalna blokada po UNCERTAIN i osobny gate probe/reconciliation. Potwierdź koszty dotychczasowych wywołań bez nowego requestu.
3. #11: jeden billing JSON zgodny ze schematem, bez cichych defaultów i martwych flag.
4. #7: testy negatywne ze spy paid provider, regresje po restarcie i timeout, CI Windows/Linux, lint i coverage. Dopiero po dowodzie regresji można zamykać ponownie otwarte Issues.
5. #6, #10: moderacja i finalizacja instrukcji Windows. #9 funkcjonalny PoC pozostaje zamknięty; nie jest dowodem wykorzystania kredytów.

Szczegółowe uwagi recenzenta, linki do konkretnych linii i checklisty akceptacji znajdują się w Issues #2 #4 #5 #6 #7 #8 #9 #10 #11 #13.
