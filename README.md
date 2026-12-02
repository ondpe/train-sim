# Czech 3D Train Simulator — Praha hl.n. – Beroun (Škoda RegioPanter)

Jednoduchý 3D vlakový simulátor běžící přímo v prohlížeči na reálné české elektrifikované dvojkolejné trati **171 (Linka S7): Praha hl.n. – Praha-Smíchov – Radotín – Černošice – Dobřichovice – Řevnice – Karlštejn – Srbsko – Beroun** (~44,5 km). Svět je vykreslen čistě pomocí beztexturových stínovaných low-poly polygonů a instancované geometrie pro maximální rychlost a čitelnost.

## Funkce
- **Reálný koridor Praha hl.n. – Beroun (36 × 26 km)** ([`scripts/build-praha-beroun.mjs`](./scripts/build-praha-beroun.mjs)):
  - Výškopis AWS Mapzen Terrarium DEM (`z=12`, krok ~67 m) plynule napojený na železniční násep.
  - Reálná trasa tratě 171 z OpenFreeMap (`z=14`) včetně **Vinohradských tunelů**, **Vyšehradského železničního mostu** přes Vltavu, řeky Berounky, hradu **Karlštejn**, Vyšehradu, lesů Českého krasu a 14 000 3D OSM budov.
  - **13 reálných stanic a zastávek** (nástupiště se žlutým bezpečnostním pruhem, vlaková hala Praha hl.n., výpravní budovy, přístřešky, noční osvětlení).
  - **Elektrické trakční vedení (3 kV DC)** — stožáry, výložníky, izolátory, trolejový drát i nosné lano.
  - **Světelná návěstidla a přejezdy PZZ** — návěstidla reagují na jízdní řád (odjezdová návěst se přepne na *Volno* v plánovaný čas odjezdu po zavření dveří).
- **Dvě elektrické jednotky Škoda RegioPanter (nátěr ČD Najbrt)**:
  - **Škoda RegioPanter 640** (3-vozový, 79,4 m, 2 040 kW, 160 km/h)
  - **Škoda RegioPanter 650** (2-vozový, 52,9 m, 1 360 kW, 160 km/h)
- **Zjednodušená 1D železniční fyzika (120 Hz)** + kloubová kinematika podvozků:
  - Trakční charakteristika elektrické jednotky, Davisův odpor, reálný sklon tratě, adheze ovlivněná deštěm (prokluz), EDB + pneumatická brzda, ARR tempomat a hlídání projetí návěsti Stůj (SPAD).
- **Čistý SVG pult strojvedoucího, jízdní řád, 2D traťová mapa (`N`) a procedurální Web Audio zvuk** (IGBT měnič, drncání kolejí, brzdy, dvoutónová houkačka, výstraha dveří).

## Ovládání
| Klávesa | Akce |
| :--- | :--- |
| `↑` / `↓` nebo `W` / `S` | Přepínání stupňů tahu a brzdy po pevných krocích (`−4` .. `0` .. `+4`) |
| `6`–`9` | Přímé stupně tahu (`+1` jemný až `+4` plný tah) |
| `5` nebo `0` / `X` | Stupeň `0` — udržování stávající rychlosti |
| `4`–`1` | Přímé stupně brzdy (`−1` jemná až `−4` plná provozní brzda) |
| `Mezerník` | Rychlobrzda / uvolnění po zásahu SPAD |
| `O` | Otevřít / zavřít dveře (u nástupiště) |
| `H` | Dvoutónová houkačka |
| `K` | ARR (tempomat) zap / vyp |
| `U` / `L` | Sběrač (pantograf) / Reflektory |
| `R` | Změna směru jízdy (jen při stání) |
| `C` | Přepnutí kamery (Kabina / Venkovní / Traťová) |
| `T` | Přeskočit čekání na plánovaný odjezd ve stanici |
| `N` | Otevřít / zavřít 2D traťovou mapu (klik na stanici přesune vlak) |
| `P` / `Backspace` | Pauza / Restartovat spoj |

## Vývoj
```bash
npm install
npm run dev                  # Lokální vývojový server
npm run build                # Produkční build do dist/
npm run data:praha-beroun    # Znovustažení a přegenerování dat koridoru Praha–Beroun
```
