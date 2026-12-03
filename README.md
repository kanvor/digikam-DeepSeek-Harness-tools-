# digiKam tools for DeepSeek Harness

Nástroje pre [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), ktoré čítajú a opravujú lokálnu knižnicu
[digiKam](https://www.digikam.org/) uloženú v MariaDB/MySQL. Bez databázového drivera — používa
`mariadb` klienta, takže funguje aj keď digiKam práve nebeží.

**Slovensky** · [English summary](#english-summary)

## Čo vie

| Nástroj | Popis |
|---|---|
| `digikam_status` | pripojenie, počty fotiek/videí/albumov/štítkov, korene kolekcií a či sú disky pripojené, stav digiKam procesu |
| `digikam_search` | hľadanie podľa názvu, albumu, štítku (vrátane podštítkov), hodnotenia, dátumu, roku, typu média, fotoaparátu, objektívu, ISO, clony, ohniskovej vzdialenosti, GPS, farby/pick labelu; zoradenie a stránkovanie |
| `digikam_photo` | detail jednej položky: cesta, dátumy, rozmery, hodnotenie, štítky, komentáre, fotoaparát, GPS, existencia súboru |
| `digikam_tags` | štítky s cestou v hierarchii a počtom fotiek |
| `digikam_tag_admin` | strom štítkov; vytvorenie, premenovanie, presun, zlúčenie a mazanie štítkov (aj celého podstromu) |
| `digikam_people` | zoznam ľudí a ich počty, fotky jedného človeka, fotky oskenované na tváre bez priradeného mena |
| `digikam_albums` | albumy, počty položiek, chýbajúce priečinky |
| `digikam_health` | chýbajúce súbory a albumy, osirelé riadky, duplicitné hashe, cykly v štítkoch, chýbajúce metadáta |
| `digikam_duplicates` | presné duplicity podľa hashu a skupiny vizuálne podobných fotiek; podobné k jednej fotke |
| `digikam_stats` | časová os, mesiace roku, fotoaparáty, objektívy, ISO, clona, hodnotenia, labely, top štítky, najväčšie albumy, GPS pokrytie |
| `digikam_geo` | fotky v oblasti alebo do vzdialenosti od bodu, súhrn GPS a hotspotov, hromadné nastavenie/zmazanie súradníc |
| `digikam_files` | súbory na disku, ktoré ešte nie sú v digiKam; export vybraných fotiek do priečinka (voliteľne zmenšených) |
| `digikam_maintenance` | kontrola databáz a veľkostí tabuliek, čistenie miniatúr (siroty, staré, úplné vyčistenie), zálohy (vytvorenie, zoznam, rotácia, obnova) |
| `digikam_sql` | jeden read-only SQL dotaz (`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `WITH`) |
| `digikam_fix` | opravy: hodnotenie, farba/pick label, štítky, popis, dátum; mazanie riadkov po zmazaných súboroch; osirelé riadky; prestavba `TagsTree` |

## Príklady

```
digikam_search  {"cameraModel":"X-T20","isoMax":400,"hasGps":true,"ratingMin":3}
digikam_people  {"person":"Alice","limit":20}
digikam_stats   {"year":2025}
digikam_geo     {"action":"list","latMin":48.1,"latMax":48.2,"lonMin":17.0,"lonMax":17.2}
digikam_duplicates {"limit":10}
digikam_maintenance {"action":"thumbs_report"}
digikam_files   {"action":"new_on_disk"}
```

## Inštalácia

1. Naklonuj alebo skopíruj tento priečinok na disk.
2. V DSH otvor **Plugins → Add plugin** a vyber priečinok, alebo z agenta zavolaj
   `plugin_manager` s `action: install_bundle` a absolútnou cestou k priečinku.
3. Doplň prihlasovacie údaje (nižšie) a reštartuj DSH, ak sa nástroje neobjavia hneď.

Predpoklady: macOS/Linux s Homebrew `mariadb` (alebo `mysql`) klientom v `PATH` či na známej ceste
a bežiaca MariaDB s databázou digiKam.

## Konfigurácia

`cordis.patch.yml` nastavuje pripojenie:

```yaml
config:
  host: 127.0.0.1
  port: 3306
  user: digikam
  database: digikam
  backupDir: ~/.dsh/digikam-backups
```

Heslo **nie je** v repozitári. Nastav ho do `~/.dsh/.env` (odporúčané):

```sh
DIGIKAM_DB_PASSWORD=tvoje-heslo
```

alebo ho doplň ako `password` do konfigurácie pluginu. Voliteľné kľúče:
`client` (cesta k `mariadb`), `thumbnailsDatabase`, `facesDatabase`, `similarityDatabase`,
`timeoutMs`.

## Bezpečnosť

- Každý zápis je predvolene **dry-run**; reálna zmena chce `confirm: true` (export a zálohy tiež).
- Ak beží digiKam, zápis sa odmietne (`allowWhileRunning: true` ho obíde) — digiKam by mohol
  zmeny prepísať v pamäti. Obnova databázy vyžaduje ukončený digiKam.
- Pred zmenou dát (metadata, štítky, GPS, mazanie riadkov) vznikne záloha core schémy do `backupDir`.
- `digikam_sql` púšťa iba čítacie príkazy a jeden statement na volanie.
- Miniatúry sa dajú vyčistiť; digiKam si ich pri potrebe vygeneruje znova.

## Ako to funguje

- Číta digiKam schému 9.x: `Images`, `ImageInformation`, `Albums`, `AlbumRoots`, `Tags`, `TagsTree`,
  `ImageTags`, `ImageComments`, `ImageMetadata`, `ImagePositions`, `ImageCopyright`, `VideoMetadata`…
- Cesta k albumu sa skladá z `AlbumRoots` (lokálny koreň = `specificPath`, výmenný = pripojený zväzok
  + `specificPath`) a `Albums.relativePath`; pripojený zväzok sa hľadá podľa `label=` v `identifier`
  a skúša `/Volumes/<label>`, `/media/...`, `/run/media/...`. Odpojený disk sa hlási ako nepripojený,
  nie ako 54-tisíc chýbajúcich súborov.
- Porovnávanie ciest je Unicode-normalizované (NFC), takže diakritika v názvoch (napr. `plaveč`) sedí.
- `digikam_files new_on_disk` označí aj súbory, ktoré vyzerajú ako Synology `_Conflict` kópie.
- Farba a pick label sú v digiKam interné štítky (`Color Label …`, `Pick Label …`), nástroj ich tak aj zapisuje.
- Štítky sa pri hľadaní rozbaľujú cez closure tabuľku `TagsTree`; zmena stromu ju prestaví.
- Podobnosť sa číta z `digikam_similarity.ImageSimilarity`; ak je prázdna, treba v digiKam spustiť
  **Tools → Maintenance → Similarity scan**.

## Obmedzenia

- Nie je to náhrada digiKam skenera: po zásahu do DB spusti v digiKam rescan, ak sa zmena neprejaví.
- Mazanie chýbajúcich súborov a `digikam_files` pracujú len s pripojenými koreňmi; odpojený disk sa preskočí.
- Duplicity sa iba reportujú, automaticky sa nezmazujú.
- Obnova zálohy nahradí obsah schémy; rob ju s ukončeným digiKam.
- Testované na macOS + MariaDB 13 + digiKam 9.2; MySQL 8 by malo fungovať tiež.

## English summary

DeepSeek Harness tools for a digiKam library stored in MariaDB/MySQL. They shell out to the
Homebrew `mariadb` client, so no Node database driver is bundled. Tools cover search with camera,
lens, ISO, aperture, GPS and label filters; single-item details; tags and tag-tree editing; people;
albums; health checks; duplicates and visual similarity; library statistics; geotags; disk-vs-database
comparison and export; database/thumbnail/backup maintenance; read-only SQL; and guarded repairs.
Every write is a dry run unless `confirm: true`, is refused while digiKam is running, and data changes
are preceded by a core-schema backup. The database password is read from `DIGIKAM_DB_PASSWORD` in
`~/.dsh/.env` or from the plugin config.

## Licencia

MIT — see [LICENSE](LICENSE).
