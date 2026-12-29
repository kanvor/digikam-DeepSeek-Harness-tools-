# digiKam tools for DeepSeek Harness

DeepSeek Harness tools that read and repair a local [digiKam](https://www.digikam.org/) library stored in
MariaDB/MySQL. No database driver is bundled: the tools call the Homebrew `mariadb` client, so they work
even when digiKam itself is not running.

[English](#english) · [Slovensky](#slovensky)

---

## English

### What it can do

| Tool | Description |
|---|---|
| `digikam_status` | Connection, photo/video/album/tag counts, collection roots and whether their disks are mounted, digiKam process state |
| `digikam_search` | Search by file name, album, tag (including sub-tags), rating, capture date or year, media type, camera, lens, ISO, aperture, focal length, GPS area, color/pick label; sorting and paging |
| `digikam_photo` | Everything about one item: path, dates, dimensions, rating, tags, comments, camera, GPS, whether the file exists |
| `digikam_tags` | Tags with their hierarchy path and photo counts |
| `digikam_tag_admin` | Tag tree; create, rename, move, merge and delete tags, including whole subtrees |
| `digikam_people` | People with photo counts, photos of one person, face-scanned photos without a person tag |
| `digikam_albums` | Albums, item counts, missing folders |
| `digikam_health` | Missing files and albums, orphan rows, duplicate hashes, tag cycles, missing metadata |
| `digikam_duplicates` | Exact duplicates by file hash, groups of visually similar photos, items similar to one photo |
| `digikam_stats` | Timeline, months of one year, cameras, lenses, ISO, aperture, ratings and labels, top tags, biggest albums, GPS coverage |
| `digikam_geo` | Photos in an area or within a distance of a point, GPS summary and hotspots, bulk set/clear coordinates |
| `digikam_files` | Media files on disk not imported into digiKam yet; export selected photos to a folder, optionally resized |
| `digikam_maintenance` | Database checks and table sizes, thumbnail cleanup (orphans, stale, full clear), backups (create, list, prune, restore) |
| `digikam_sql` | One read-only SQL statement (`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `WITH`) |
| `digikam_fix` | Repairs: rating, color/pick label, tags, caption, capture date; remove rows for deleted files; orphan cleanup; rebuild `TagsTree` |

### Examples

```
digikam_search      {"cameraModel":"X-T20","isoMax":400,"hasGps":true,"ratingMin":3}
digikam_people      {"person":"Alice","limit":20}
digikam_stats       {"year":2025}
digikam_geo         {"action":"list","latMin":48.1,"latMax":48.2,"lonMin":17.0,"lonMax":17.2}
digikam_duplicates  {"limit":10}
digikam_maintenance {"action":"thumbs_report"}
digikam_files       {"action":"new_on_disk"}
digikam_files       {"action":"export","filter":{"tag":"Travel","year":2024},"outputDir":"~/Desktop/vyber","maxSize":2000,"dryRun":false,"confirm":true}
```

### Installation

1. Clone or copy this directory to disk.
2. In DSH open **Plugins → Add plugin** and pick the directory, or from an agent call
   `plugin_manager` with `action: install_bundle` and the absolute directory path.
3. Fill in the credentials (below) and restart DSH if the tools do not appear immediately.

Requirements: macOS/Linux with a Homebrew `mariadb` (or `mysql`) client in `PATH` or at a known path,
and a running MariaDB with the digiKam database.

### Configuration

`cordis.patch.yml` holds the connection:

```yaml
config:
  host: 127.0.0.1
  port: 3306
  user: digikam
  database: digikam
  backupDir: ~/.dsh/digikam-backups
```

The password is **not** in the repository. Put it into `~/.dsh/.env` (recommended):

```sh
DIGIKAM_DB_PASSWORD=your-password
```

or add it as `password` to the plugin configuration. Optional keys: `client` (path to `mariadb`),
`thumbnailsDatabase`, `facesDatabase`, `similarityDatabase`, `timeoutMs`.

### Safety

- Every write is a **dry run** by default; a real change needs `confirm: true` (export and backups too).
- While digiKam is running, writes are refused (`allowWhileRunning: true` bypasses it) — digiKam could
  overwrite the change from memory. Restoring a database requires a quit digiKam.
- Before changing data (metadata, tags, GPS, deleting rows) a backup of the core schema is written to
  `backupDir`.
- `digikam_sql` accepts read-only statements only, one statement per call.
- Thumbnails can be cleared; digiKam regenerates them when needed.

### How it works

- Reads the digiKam 9.x schema: `Images`, `ImageInformation`, `Albums`, `AlbumRoots`, `Tags`, `TagsTree`,
  `ImageTags`, `ImageComments`, `ImageMetadata`, `ImagePositions`, `ImageCopyright`, `VideoMetadata`…
- Album folders are built from `AlbumRoots` (local root = `specificPath`, removable root = the mounted
  volume + `specificPath`) and `Albums.relativePath`. The volume is resolved from `label=` in `identifier`
  and probed under `/Volumes/<label>`, `/media/...`, `/run/media/...`. A disconnected disk is reported as
  unmounted instead of as tens of thousands of missing files.
- Path comparison is Unicode-normalized (NFC), so diacritics in names match between database and disk.
- Color and pick labels are internal digiKam tags (`Color Label …`, `Pick Label …`); the tools read and
  write them the same way.
- Tags are expanded through the `TagsTree` closure table during search. digiKam maintains that closure
  with database triggers on `Tags`, so tag changes rely on those triggers and only fall back to manual
  closure maintenance when a database has none.
- Similarity is read from `digikam_similarity.ImageSimilarity`; when it is empty, run
  **Tools → Maintenance → Similarity scan** in digiKam.
- `digikam_files new_on_disk` flags files that look like Synology `_Conflict` copies.

### Limitations

- Not a replacement for the digiKam scanner: after changing the database, rescan in digiKam if the change
  does not show up.
- Missing-file removal and `digikam_files` only work with mounted roots; an unmounted disk is skipped.
- Duplicates are only reported, never deleted automatically.
- Restoring a backup replaces the schema content; do it with digiKam quit.
- Tested on macOS + MariaDB 13 + digiKam 9.2; MySQL 8 should work as well.

---

## Slovensky

### Čo vie

| Nástroj | Popis |
|---|---|
| `digikam_status` | Pripojenie, počty fotiek/videí/albumov/štítkov, korene kolekcií a či sú disky pripojené, stav digiKam procesu |
| `digikam_search` | Hľadanie podľa názvu, albumu, štítku (vrátane podštítkov), hodnotenia, dátumu alebo roku, typu média, fotoaparátu, objektívu, ISO, clony, ohniskovej vzdialenosti, GPS oblasti, farby/pick labelu; zoradenie a stránkovanie |
| `digikam_photo` | Všetko o jednej položke: cesta, dátumy, rozmery, hodnotenie, štítky, komentáre, fotoaparát, GPS, existencia súboru |
| `digikam_tags` | Štítky s cestou v hierarchii a počtom fotiek |
| `digikam_tag_admin` | Strom štítkov; vytvorenie, premenovanie, presun, zlúčenie a mazanie štítkov vrátane celých podstromov |
| `digikam_people` | Ľudia s počtami fotiek, fotky jedného človeka, fotky oskenované na tváre bez priradeného mena |
| `digikam_albums` | Albumy, počty položiek, chýbajúce priečinky |
| `digikam_health` | Chýbajúce súbory a albumy, osirelé riadky, duplicitné hashe, cykly v štítkoch, chýbajúce metadáta |
| `digikam_duplicates` | Presné duplicity podľa hashu, skupiny vizuálne podobných fotiek, položky podobné jednej fotke |
| `digikam_stats` | Časová os, mesiace jedného roku, fotoaparáty, objektívy, ISO, clona, hodnotenia a labely, top štítky, najväčšie albumy, GPS pokrytie |
| `digikam_geo` | Fotky v oblasti alebo do vzdialenosti od bodu, súhrn GPS a hotspotov, hromadné nastavenie/zmazanie súradníc |
| `digikam_files` | Médiá na disku, ktoré ešte nie sú v digiKam-e; export vybraných fotiek do priečinka, voliteľne zmenšených |
| `digikam_maintenance` | Kontrola databáz a veľkostí tabuliek, čistenie miniatúr (siroty, staré, úplné vyčistenie), zálohy (vytvorenie, zoznam, rotácia, obnova) |
| `digikam_sql` | Jeden read-only SQL príkaz (`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `WITH`) |
| `digikam_fix` | Opravy: hodnotenie, farba/pick label, štítky, popis, dátum; mazanie riadkov po zmazaných súboroch; osirelé riadky; prestavba `TagsTree` |

### Príklady

```
digikam_search      {"cameraModel":"X-T20","isoMax":400,"hasGps":true,"ratingMin":3}
digikam_people      {"person":"Alice","limit":20}
digikam_stats       {"year":2025}
digikam_geo         {"action":"list","latMin":48.1,"latMax":48.2,"lonMin":17.0,"lonMax":17.2}
digikam_duplicates  {"limit":10}
digikam_maintenance {"action":"thumbs_report"}
digikam_files       {"action":"new_on_disk"}
digikam_files       {"action":"export","filter":{"tag":"Travel","year":2024},"outputDir":"~/Desktop/vyber","maxSize":2000,"dryRun":false,"confirm":true}
```

### Inštalácia

1. Naklonuj alebo skopíruj tento priečinok na disk.
2. V DSH otvor **Plugins → Add plugin** a vyber priečinok, alebo z agenta zavolaj
   `plugin_manager` s `action: install_bundle` a absolútnou cestou k priečinku.
3. Doplň prihlasovacie údaje (nižšie) a reštartuj DSH, ak sa nástroje neobjavia hneď.

Predpoklady: macOS/Linux s Homebrew `mariadb` (alebo `mysql`) klientom v `PATH` či na známej ceste
a bežiaca MariaDB s databázou digiKam.

### Konfigurácia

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

alebo ho doplň ako `password` do konfigurácie pluginu. Voliteľné kľúče: `client` (cesta k `mariadb`),
`thumbnailsDatabase`, `facesDatabase`, `similarityDatabase`, `timeoutMs`.

### Bezpečnosť

- Každý zápis je predvolene **dry-run**; reálna zmena chce `confirm: true` (export a zálohy tiež).
- Ak beží digiKam, zápis sa odmietne (`allowWhileRunning: true` ho obíde) — digiKam by mohol zmeny
  prepísať v pamäti. Obnova databázy vyžaduje ukončený digiKam.
- Pred zmenou dát (metadata, štítky, GPS, mazanie riadkov) vznikne záloha core schémy do `backupDir`.
- `digikam_sql` púšťa iba čítacie príkazy, jeden príkaz na volanie.
- Miniatúry sa dajú vyčistiť; digiKam si ich pri potrebe vygeneruje znova.

### Ako to funguje

- Číta digiKam schému 9.x: `Images`, `ImageInformation`, `Albums`, `AlbumRoots`, `Tags`, `TagsTree`,
  `ImageTags`, `ImageComments`, `ImageMetadata`, `ImagePositions`, `ImageCopyright`, `VideoMetadata`…
- Cesta k albumu sa skladá z `AlbumRoots` (lokálny koreň = `specificPath`, výmenný koreň = pripojený
  zväzok + `specificPath`) a `Albums.relativePath`. Zväzok sa hľadá podľa `label=` v `identifier`
  a skúša `/Volumes/<label>`, `/media/...`, `/run/media/...`. Odpojený disk sa hlási ako nepripojený,
  nie ako desaťtisíce chýbajúcich súborov.
- Porovnávanie ciest je Unicode-normalizované (NFC), takže diakritika v názvoch sedí medzi databázou
  a diskom.
- Farba a pick label sú v digiKam interné štítky (`Color Label …`, `Pick Label …`), nástroje ich tak
  aj zapisujú.
- Štítky sa pri hľadaní rozbaľujú cez closure tabuľku `TagsTree`. digiKam ju udržiava pomocou
  databázových triggerov na tabuľke `Tags`, takže zmeny štítkov sa spoliehajú na ne a ručné
  prestavovanie sa použije len v databáze bez triggerov.
- Podobnosť sa číta z `digikam_similarity.ImageSimilarity`; ak je prázdna, treba v digiKam spustiť
  **Tools → Maintenance → Similarity scan**.
- `digikam_files new_on_disk` označí aj súbory, ktoré vyzerajú ako Synology `_Conflict` kópie.

### Obmedzenia

- Nie je to náhrada digiKam skenera: po zásahu do databázy spusti v digiKam rescan, ak sa zmena
  neprejaví.
- Mazanie chýbajúcich súborov a `digikam_files` pracujú len s pripojenými koreňmi; odpojený disk sa
  preskočí.
- Duplicity sa iba reportujú, automaticky sa nezmazávajú.
- Obnova zálohy nahradí obsah schémy; rob ju s ukončeným digiKam.
- Testované na macOS + MariaDB 13 + digiKam 9.2; MySQL 8 by malo fungovať tiež.

## Licencia

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

MIT + No Capture License 1.1 (MITNC-1.1) — see [LICENSE](LICENSE).
