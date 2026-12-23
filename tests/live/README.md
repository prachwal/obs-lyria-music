# Testy live (wyłącznie opt-in)

Ten katalog **nie** jest uruchamiany w CI (`vitest` nie odpala żadnych płatnych wywołań).

Przed pierwszym testem live z Google Lyria 4:
1. Wykonaj checklistę z **Issue `#13 [00/P0]`** (preflight kredytów Google Developer Program **Gen AI & Cloud** w Cloud Billing, powiązanie `GEMINI_PROJECT_ID`, lokalny plik `.env` poza git, lokalny plik potwierdzenia `./data/billing-confirmation.json`).
2. Ustaw jawnie `mode: "live"` oraz `allowPaidGeneration: true` w lokalnym `config.json`.
3. Wykonaj **1 request** za zgodą operatora (maks. `$0.10`) i zweryfikuj pokrycie kredytem w Cloud Billing przed kolejnymi próbami.
