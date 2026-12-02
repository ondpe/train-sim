# Czech 3D Train Simulator — Praha–Beroun & Praha–Řepy (RegioPanter & RegioFox)

Jednoduchý 3D vlakový simulátor běžící přímo v prohlížeči na dvou reálných českých tratích v jednom sdíleném koridoru:
- **Trať 171 (Linka S7 / R16)**: elektrifikovaná dvojkolejná trať **Praha hl.n. – Praha-Smíchov – Radotín – Černošice – Dobřichovice – Řevnice – Karlštejn – Srbsko – Beroun** (44,4 km, 13 stanic).
- **Trať 122 (Pražský Semmering / Linka S65)**: malebná jednokolejná motorová trať **Praha hl.n. – Praha-Smíchov – Praha-Žvahov – Praha-Jinonice – Praha-Cibulka – Praha-Stodůlky – Praha-Řepy (Zličín)** (19,1 km, 7 stanic, prudké stoupání přes Hlubočepské viadukty +165 m nad Vltavu, trolej končí za Smíchovem).

Svět je vykreslen čistě pomocí beztexturových stínovaných low-poly polygonů a instancované geometrie pro maximální rychlost a čitelnost.

## Funkce
- **Reálný koridor Praha hl.n. – Beroun & Praha-Řepy (36 × 26 km)** ([`scripts/build-praha-beroun.mjs`](./scripts/build-praha-beroun.mjs)):
  - Výškopis AWS Mapzen Terrarium DEM (`z=12`, krok ~67 m) plynule napojený na železniční násep.
  - Reálné trasy tratí 171 a 122 z OpenFreeMap (`z=14`) včetně **Vinohradských tunelů**, **Vyšehradského železničního mostu**, **Hlubočepských viaduktů**, řeky Berounky, hradu **Karlštejn**, lesů Českého krasu a 15 000 3D OSM budov.
  - **20 stanic a zastávek** na obou tratích (nástupiště se žlutým bezpečnostním pruhem, vlaková hala Praha hl.n., výpravní budovy, jednokolejné zastávky, noční osvětlení).
  - **Částečná i plná elektrifikace (3 kV DC)** — stožáry, výložníky, izolátory, trolejový drát i nosné lano (na trati 122 končí trolej za Praha-Smíchov).
  - **Světelná návěstidla, rychlostníky a přejezdy PZZ** — návěstidla reagují na jízdní řád (odjezdová návěst se přepne na *Volno* v plánovaný čas odjezdu po zavření dveří), čitelné 3D české rychlostníky i předvěstníky.
- **Tři jednotky v nátěru ČD Najbrt**:
  - **Škoda RegioPanter 640** (3-vozový elektrický, 79,4 m, 2 040 kW, 160 km/h)
  - **Škoda RegioPanter 650** (2-vozový elektrický, 52,9 m, 1 360 kW, 160 km/h)
  - **PESA RegioFox 847** (2-vozový motorový, 44,4 m, Rolls-Royce MTU 750 kW, 120 km/h)
- **Zjednodušená 1D železniční fyzika (120 Hz)** + kloubová kinematika podvozků po hladké kubické křivce:
  - Elektrická i motorová trakční charakteristika (včetně simulace otáček motoru MTU), Davisův odpor, reálný sklon tratě, adheze ovlivněná deštěm, EDB/retardér + pneumatická brzda, ARR tempomat a hlídání projetí návěsti Stůj (SPAD).
- **Čistý SVG pult strojvedoucího, jízdní řád, 2D traťová mapa (`N`) a procedurální Web Audio zvuk** (IGBT měnič pro Panter, 6válcový diesel MTU + turbo pro RegioFox, drncání kolejí, brzdy, dvoutónová houkačka, výstraha dveří).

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
