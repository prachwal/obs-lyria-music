# Research — stan 2026-12-23

## Google Gemini Developer API
Źródło: https://ai.google.dev/gemini-api/docs/music-generation (aktualny redirect: https://aistudio.google.com/docs/music-generation)
Model: https://aistudio.google.com/docs/models/lyria-4
Cennik: https://aistudio.google.com/docs/pricing#lyria-4

- Lyria 4 (`lyria-4`) — generacja pełnych utworów z tekstu i instrumentalnych referencji, wokal/tekst, wyjście stereo 48 kHz MP3/WAV, orientacyjnie 45 s–5 min. Czas wynika z promptu, nie gwarantowana dokładna długość. Płatny tier, $0.10/request (także edycja). Budżet ustawiany na własne ryzyko, cena do ponownej weryfikacji przed deploymentem.
- Lyria 3.5 (`lyria-3.5`) — alternatywny model generowania audio i tekstu do ok. 3 min, 44.1 kHz.
- Lyria 3 Clip (`lyria-3-clip-preview`) — krótkie 30 s klipy. Nie przełączaj modelu automatycznie.
- Lyria RealTime (`lyria-realtime-exp`) / Live Music API zakończono 15.12.2026 wg dokumentacji; nie stosować.
- Vertex AI Lyria 3 / Pro istnieją niezależnie (https://cloud.google.com/blog/products/ai-machine-learning/lyria-3-and-lyria-3-pro-on-vertex-ai), ale wybrany model Lyria 4 jest dokumentowany w Gemini Developer API. Nie mieszaj endpointów, billing ani kluczy.

### Kontrakt do PoC
Użyj @google/genai i `new GoogleGenAI({apiKey: process.env.GEMINI_API_KEY, httpOptions:{apiVersion:"v1beta",timeout:300000}})`. Interactions API:
```ts
const interaction = await client.interactions.create({
  model: "lyria-4",
  input: "Original upbeat 90-second electropop song with Polish lyrics about a friendly gaming mishap, catchy chorus and original melody."
});
const b64 = interaction.output_audio?.data;
const lyrics = interaction.output_text;
if (!b64) throw new Error("NO_AUDIO");
const bytes = Buffer.from(b64, "base64"); // następnie ścisła walidacja, bezpośrednio nie publikować
```
Raw REST: POST https://generativelanguage.googleapis.com/v1beta/interactions, headers Content-Type application/json, x-goog-api-key, Api-Revision: 2026-05-20; body {model:"lyria-4",input:"..."}. Dla WAV response_format {type:"audio",mime_type:"audio/wav"}; MVP MP3. REST przykłady w dokumentacji wskazują ścieżkę steps -> model_output -> content -> audio -> data; zweryfikuj na realnym wyniku. Nie zakładaj obowiązkowego interaction.id; w SDK output_audio jest wygodnym accessorem. W przypadku odmowy/braku audio nie odtwarzaj. Błędy 400/401/403/429/5xx/timeout loguj bez sekretów; po wysłanym żądaniu brak automatycznych retry, aż wyjaśnisz naliczenie. 
Przykładowy lokalny budżet 10 zgłoszeń dziennie x 10 centów = $1 (bez podatków i ewentualnych innych wywołań); nie zastępuje limitów Google Cloud. Skonfiguruj alerty billing oraz monitoruj aktualny cennik i rate limits: https://ai.google.dev/gemini-api/docs/rate-limits.
Klucze z https://aistudio.google.com/api-keys, projekt płatny. Nie testowano konta, quota ani dostępności modelu z Polski; PoC zadanie 01. Nie generowano muzyki ani nie poniesiono kosztów.

## OBS
https://obsproject.com/kb/remote-control-guide — WebSocket wbudowany od OBS 28, zalecane hasło.
https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md — żądania SetInputSettings, GetMediaInputStatus, TriggerMediaInputAction, zdarzenia MediaInputPlaybackStarted/Ended i identyfikatory źródeł. Dokumentacja protokołu, nie gwarancja kluczy ffmpeg_source; weryfikacja przez realne GetInputSettings i wersję OBS.
https://github.com/obs-websocket-community-projects/obs-websocket-js — adapter JS, wersję przypiąć w implementacji.
Dedykowany Media Source zapewnia osobny suwak miksowania, możliwość kontrolowania zatrzymania i routing ścieżek. Test realnego nagrania wymaga OBS na komputerze.

## Twitch
https://dev.twitch.tv/docs/chat/authenticating/ — installed chatbot: user token `user:read:chat`, opcjonalny `user:write:chat` dla odpowiedzi.
https://dev.twitch.tv/docs/eventsub/handling-websocket-events/ — welcome, keepalive, reconnect, revocation i obsługa sesji.
https://dev.twitch.tv/docs/eventsub/eventsub-subscription-types/#channelchatmessage — channel.chat.message v1, warunki broadcaster_user_id i user_id, event message_id.
https://dev.twitch.tv/docs/api/reference/#send-chat-message — odpowiedzi przez Helix API.
https://dev.twitch.tv/docs/authentication/ — rejestracja i OAuth; sprawdzić aktualną walidację, refresh i redirect przed implementacją. Aplikacja lokalna korzysta z EventSub WS, nie potrzebuje publicznego webhooka.
https://www.twitch.tv/p/en/legal/community-guidelines/music/ — zasady publikacji muzyki (strony nie udało się otworzyć w research; zweryfikować manualnie przed wdrożeniem). Warunki Google: https://ai.google.dev/gemini-api/terms. Nie traktuj wygenerowanego audio jako automatycznej gwarancji praw/licencji.

## Niepotwierdzone / wymagane eksperymenty
Czas i cena rzeczywistej generacji, rozliczenie błędów, jakość PL wokalu, maksymalne rzeczywiste response bytes, wersja SDK, zachowanie z nieaktywną sceną, restart i MediaInputPlaybackEnded oraz monitoring. Zapisać wyniki PoC w docs/POC.md. Przegląd dokumentacji na 23.12.2026, nie test live.

## Rozliczenie Google Developer Program (wymóg P0)
Oficjalne informacje: https://developers.google.com/profile/help/benefits — kredyty Gen AI & Cloud obejmują Gemini API/AI Studio; Google AI Pro $10/mies., Ultra 5x $40, Ultra 20x $100. Nie zakładaj konkretnego salda ani osobistego planu; weryfikacja na koncie operatora. Flow Music ma oddzielną pulę: https://support.google.com/googleone/answer/14534406. Nie używamy jej w API. https://ai.google.dev/gemini-api/docs/billing — Prepay wymaga dodatniego opłaconego salda, kwalifikowane kredyty zużywane przed przedpłatą, kredyty powitalne $300 co do zasady nie obejmują Gemini API. Raportowanie kosztu bywa opóźnione; brak potwierdzonego per-request credit-only. Z tego względu #13 wymaga ręcznego PoC rozliczenia, guard fail-closed, rezerwy i zakazu automatycznego fallbacku. Nie gwarantuj zerowego kosztu rzeczywistego.
