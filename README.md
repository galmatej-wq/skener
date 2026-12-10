# Skener dokumentov

Osobná webová aplikácia (PWA) na skenovanie dokumentov mobilom do PDF/JPG.

- Odfotenie alebo výber z galérie (aj viac fotiek naraz)
- Automatická detekcia okrajov dokumentu, ručná úprava rohov a strán s lupou
- Narovnanie perspektívy, otočenie
- 4 úpravy: Farebný sken, Odtiene sivej, Čiernobiely, Originál (odstránenie tieňov)
- Viac strán v dokumente: poradie, úprava, mazanie
- Export: PDF (A4 alebo podľa dokumentu) alebo JPG; kvalita Malá / Štandard / Vysoká
- Stiahnutie a zdieľanie (e-mail, WhatsApp…)
- História dokumentov 30 dní od poslednej úpravy, uložená len v telefóne

Všetko sa spracúva priamo v zariadení – fotky sa nikam neodosielajú.

## Technológie
Čisté HTML/CSS/JS bez build kroku. `vendor/opencv.js` (OpenCV 4.10, Apache 2.0),
`vendor/pdf-lib.min.js` (pdf-lib 1.17.1, MIT). Service worker zabezpečuje offline režim.

## Spustenie lokálne
```
python3 -m http.server 8000
```
Fotoaparát v mobile vyžaduje HTTPS (napr. GitHub Pages).

## Aktualizácia
Pri zmene súborov zvýšte `VERSION` v `sw.js`, aby sa v telefóne načítala nová verzia.
