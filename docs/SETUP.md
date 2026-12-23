# Instrukcja konfiguracji (projekt, nie działająca aplikacja)

1. Windows 11: zainstaluj wspierany Node.js LTS i OBS Studio 28+ z WebSocket 5. Po implementacji `npm ci`, `npm run build`, `npm run doctor`, `npm start` (polecenia docelowe).
2. OBS: Tools -> WebSocket Server Settings, włącz serwer, port 4455, silne hasło. Firewall ogranicz do tego samego hosta; nie publikuj portu. W aktywnej scenie dodaj Media Source AI Music, loop off, sprawdź ścieżki audio i monitoring. Przetestuj krótki własny WAV/MP3.
3. Google AI Studio: utwórz klucz API dla płatnego projektu; potwierdź dostępność Lyria 4, cennik i limity. Ustaw budżet/alerty. Nie wpisuj klucza na czacie, w kodzie ani w publicznym repo.
4. Twitch Developer Console: zarejestruj aplikację, użyj zatwierdzonego OAuth user flow, scopes user:read:chat i opcjonalnie user:write:chat. Ustaw broadcaster/user ID z API, obsłuż refresh i token validation. Nie commituj tokenów.
5. Skopiuj .env.example jako .env i config.example.json jako config.json; ustaw wartości lokalnie, katalog danych na tym samym komputerze co OBS. Sekrety tylko env/bezpieczny lokalny magazyn. Początkowo mock=true. W real mode ustaw jawnie allowPaidGeneration=true oraz limity. Ręcznie zweryfikuj konfigurację.
6. Po implementacji: mock E2E -> real PoC na własnym koncie -> nagranie OBS, potwierdź brak podwójnego audio -> test !music stop -> stream. Nie uruchamiaj produkcyjnie przed testem.

## Troubleshooting
404 Google: model i v1beta; 401/403: klucz/billing/uprawnienia; 429: quota/billing, bez automatycznego retry; timeout: UNCERTAIN. OBS brak dźwięku: sprawdź scenę, typ źródła, ścieżkę pliku, aktywność, mute, audio track i monitoring. Twitch brak eventów: session_welcome, subscription, scope, user/broadcaster ID. Nie umieszczaj sekretów w screenshotach/logach.
