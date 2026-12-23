# Plan wdrożenia — 2026-12-23

## Zakres i decyzje
MVP to zewnętrzna wtyczka (companion agent) uruchamiana obok OBS, nie natywny DLL. Komendy pochodzą z Twitch, ale niezależny CommandPort pozwoli dodać CLI, Streamer.bot, Discord lub panel. Windows 11 docelowo, testy Linux. Node.js LTS (wybrać wersję wspieraną wraz z lockfile), TypeScript strict, npm, @google/genai, obs-websocket-js, SQLite, Vitest, Zod, MCP SDK, opcjonalny Hono dla panelu localhost. Nie wymagamy Vercel w MVP; nie umieszczamy WebSocket OBS w internecie. 

## Diagram
```mermaid
flowchart LR
  T[Twitch EventSub] --> C[Command parser + authorization]
  CLI[CLI / MCP] --> C
  C --> Q[(SQLite queue and budget)]
  Q --> W[Generation worker]
  W --> G[Google Lyria 4]
  G --> V[Audio validation]
  V --> F[Local file + metadata]
  F --> P[Playback worker]
  P --> O[OBS WebSocket 5 / AI Music Media Source]
  O --> S[Stream audio mixer]
  O --> P
  P --> Q
```

## Kontrakty
- CommandEnvelope {source, eventId, actorId, roles, channelId, receivedAt, text}.
- MusicRequest {jobId, prompt, mode: vocal|instrumental, language, targetDurationSec, model, createdAt}. Nigdy nie traktuj promptu jako polecenia systemowego, kodu lub ścieżki.
- MusicProvider.generate(request, signal) -> MusicArtifact {mime, bytes, optionalLyrics, optionalProviderInteractionId}; mock i Gemini.
- AudioStorage.persist(artifact, jobId) -> {absolutePath, sha256, mime, sizeBytes, durationMs}; ograniczenia wielkości i długości, plik częściowy, atomowy rename.
- PlaybackPort: connect, inspectSource, prepare, play, stop, getStatus, onEnded; tylko dedykowane źródło.
- ChatPort: receive, reply; CLI bez OAuth; MCP korzysta z tych samych usług.
- JobRepository + BudgetRepository: jedna transakcja dla deduplikacji, limitów i rezerwacji; dependency injection interfejsów.

## Komendy i UX
!song <prompt>, !instrumental <prompt> -> potwierdzenie jobId, pozycja w kolejce lub przyczyna odmowy. !music status (stan kolejki i aktualny utwór), !music skip (zakończenie utworu), !music stop (panic stop + wstrzymanie odtwarzania), !music resume (wznowienie przez moderatora). Brak uprawnień => brak kosztu. Domyślna rola broadcaster/moderator; widzowie dopiero po świadomym włączeniu. Polskie teksty; krótkie komunikaty i brak spamowania. !music stop wymaga decyzji operatora o dalszym odtwarzaniu.

## Przepływ i maszyna stanów
QUEUED -> GENERATING -> VALIDATING -> READY -> STARTING -> PLAYING -> COMPLETED. Alternatywy REJECTED, FAILED, CANCELLED, UNCERTAIN (płatne wywołanie o nieznanym wyniku), PAUSED/READY przy niedostępnym OBS. Wszystkie przejścia walidowane i trwałe.
1. EventSub welcome/reconnect, deduplikacja message_id i raw event ID; parser i auth, budżet przed przyjęciem.
2. Jeden worker: połączenie z API, limit czasu 300 s, weryfikacja odpowiedzi i audio, zapis z UUID. Nie zastępuj nieznanego wyniku ponownym płatnym żądaniem; operator rozstrzyga.
3. Player niezależny, jeden utwór naraz. Źródło aktywne w scenie, poprawne ścieżki nagrywania/streamingu i monitoring. Weryfikuj start, obserwuj event końca + poll status. Odróżniaj eventy z poprzednich jobów, nie odtwarzaj automatycznie kolejnego przy braku potwierdzenia stanu.
4. Odłączenie OBS nie skutkuje ponowną generacją. Po restarcie recover QUEUED/READY, GENERATING/STARTING/PLAYING -> wymagają uzgodnienia stanu; startup nie odtwarza samoczynnie muzyki.
5. Pliki usuwaj po TTL tylko poza aktywną kolejką, zachowaj sumę kontrolną i metadane. Stop i cancel nie gwarantują uniknięcia rozliczenia rozpoczętej generacji.

## Dane SQLite (plan)
jobs(id PK, dedupKey UNIQUE, source, actorId, prompt, mode, model, status, createdAt, updatedAt, attemptId, providerInteractionId NULL, errorCode NULL, durationMs, path, sha256); budget_reservations(jobId PK, dayUtc, amountUsdCents, status); job_events(id, jobId, fromState, toState, timestamp, errorCode), settings (schema version). Nie przechowuj access tokenów w SQLite bez odpowiedniego zabezpieczenia; ogranicz retencję promptów. Parametryzuj SQL, migracje i indeks status/createdAt. Limit dzienny w centach i rezerwacja w transakcji; nieznane koszty zachowuj jako zarezerwowane do wyjaśnienia.

## OBS
OBS 28+ z WebSocket 5, hasło, localhost:4455. Ręczne przygotowanie źródła Media Source o nazwie AI Music; source kind ffmpeg_source zweryfikować w GetInputList. Ustaw lokalny plik absolutną ścieżką z Windows, loop=false i właściwy restart/close setting. Sprawdź SetInputSettings, TriggerMediaInputAction (STOP/RESTART), GetMediaInputStatus, MediaInputPlaybackEnded. Parametry inputSettings nie są w pełni ustandaryzowane w protokole (GetInputDefaultSettings/GetInputSettings + test w docelowej wersji). Nie zmieniaj globalnych ścieżek czy głośności bez decyzji. Scena z widocznym źródłem lub zagnieżdżona scena muzyczna; test faktycznego audio nagraniem. Unikaj dublowania monitoringu i Desktop Audio.

## Diagnostyka MCP-first
MCP stdio, narzędzia: music_health, music_queue, music_job(id), music_generate(prompt, mode, live=false), music_play(jobId), music_skip, music_stop, music_resume, obs_status, music_budget. Wyniki JSON, kody errors, correlationId. Tryb live jawny + te same role/budżet co czat; testy mock nie wymagają sieci. CLI doctor/status/test-play. Logi bez kluczy, tokenów i Base64; opcjonalny redacted prompt. Metryki: queue depth, generation latency ms, failure codes, file bytes, playback latency, reserved/spent cents. 

## Etapy i DoD
- P0: 01 PoC modelu, 02 szkielet, 03–06 porty i stan.
- P1: 07 integracja, 08 MCP, 09 bezpieczeństwo, 10 CI.
- P2: 11 pakiet Windows i smoke/live test; 12 opcjonalna chmura.
- Każde Issue ma checklistę i AC; odhaczać tylko po dowodzie z testu. Release MVP: test offline, płatny PoC (opt-in), nagranie OBS z piosenką polską i instrumentalną, niezawodny panic stop, brak wycieku sekretów, dokumentacja wdrożenia.
- Zakładana struktura src/core, src/providers, src/adapters/twitch, src/adapters/obs, src/storage, src/mcp, src/cli, tests/unit, tests/contract, tests/e2e, tests/live, scripts, docs. Na razie repo zawiera plan i szablony, nie kod wykonawczy.

## Ryzyka
Opóźnienie do kilku minut, odmowa modelu, nieznany stan po timeout, zmieniające się ceny i API, jakość polskiego wokalu do sprawdzenia, niestabilna scena, treść wygenerowana inna niż oczekiwana. Nie gwarantuj praw do streamowania każdego wygenerowanego utworu. Oryginalny content, moderator i kill switch. Opcjonalny panel Vercel: projekt dopiero po MVP, agent inicjuje połączenia, prywatny storage i worker poza krótkimi funkcjami; brak bezpośredniej ekspozycji OBS.
