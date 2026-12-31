# Zasady dla agentów (Codex i Claude Code)

Ten plik czytają oba narzędzia; `CLAUDE.md` tylko go importuje. Repozytorium jest publiczne. To jedyne aktualne źródło RentCars; kopia w repo `discovercars-tool` jest nieaktualna.

Projekt MMSL (MM Cars Rental): kontekst firmy, systemy i decyzje przekrojowe w `~/.agents/docs/mmsl.md`.

## Co uruchamia scalenie

- Planowe zbieranie cen (10:17 i 19:17 czasu warszawskiego) działa bezpośrednio na serwerze OVH (`ops/ovh/`, instalacja `ops/ovh/install.sh`) sekwencyjnie z jednego stałego IP, jedną sesją przeglądarki i jawnym `User-Agent: MMCarsRental-PriceMonitor/1.0`. Po zebraniu OVH wysyła paczkę do roboczego release'u `ovh-report-bundle` i uruchamia workflow „RentCars publish OVH report” (`rentcars-publish-ovh.yml`), który publikuje raport na GitHub Pages i wysyła podsumowanie na Telegram.
- Harmonogramy GitHuba w „RentCars daily run” i „RentCars daily watchdog” są wyłączone (zostały tylko do ręcznego uruchomienia), bo RentCars.pl zwraca HTTP 403 dla zakresów IP Azure używanych przez runnery GitHuba. „RentCars morning status” działa tylko na ręczne uruchomienie.
- Zmiana plików w `ops/ovh/` działa dopiero po ponownym `ops/ovh/install.sh` na serwerze.
- `gh workflow run` uruchamiaj tylko na wyraźną prośbę.

## Testy

- Lokalnie: `npm test` (pełny pakiet przed PR i scaleniem); w szybkiej pętli iteracyjnej przy zmianach czystej logiki JS można używać `npm run test:fast` (pomija testy uruchamiające Chromium i ciężkie pętle workflow).
- W osobnym worktree nie uruchamiaj `npm ci` — wystarczy `NODE_PATH=/home/ubuntu/projects/rentcars-tool/node_modules` albo symlink do `node_modules`.
- „RentCars push smoke” startuje dopiero po scaleniu do `main` (uruchamia `npm test` bez ruchu do RentCars.pl z Azure), więc PR nie ma testów na GitHubie i o scaleniu decyduje `npm test` uruchomiony lokalnie; podaj jego wynik w opisie PR. Po scaleniu sprawdź wynik smoke: `gh run list -w "RentCars push smoke" -L 1`.

## Publiczne repo

Wyniki (`output/`), sekrety i dane osobowe zostają poza commitami. Konfiguracja trafia do repo tylko jako `*.example.json`.
