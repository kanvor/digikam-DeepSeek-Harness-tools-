# digiKam tools for DeepSeek Harness

Nástroje pre [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), ktoré čítajú a opravujú lokálnu knižnicu
[digiKam](https://www.digikam.org/) uloženú v MariaDB/MySQL. Bez databázového drivera — používa
`mariadb` klienta, takže funguje aj keď digiKam práve nebeží.

**Slovensky** · [English summary](#english-summary)

## Čo vie

| Nástroj | Popis |
|---|---|
| `digikam_status` | pripojenie, počty fotiek/videí/albumov/štítkov, korene kolekcií a či sú disky pripojené, stav digiKam procesu |
| `digikam_search` | hľadanie podľa názvu súboru, albumu, štítku (vrátane podštítkov), hodnotenia, dátumu, typu média; stránkovanie |
| `digikam_photo` | detail jednej položky: cesta, dátumy, rozmery, hodnotenie, štítky, komentáre, fotoaparát, GPS, existencia súboru |
| `digikam_tags` | štítky s cestou v hierarchii a počtom fotiek |
| `digikam_albums` | albumy, počty položiek, chýbajúce priečinky |
| `digikam_health` | chýbajúce súbory a albumy, osirelé riadky, duplicitné hashe, cykly v štítkoch, chýbajúce metadáta |
| `digikam_sql` | jeden read-only SQL dotaz (`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `WITH`) |
| `digikam_fix` | opravy: hodnotenie, farba/pick label, štítky, popis, dátum; mazanie riadkov po zmazaných súboroch; osirelé riadky; prestavba `TagsTree` |

## Inštalácia

1. Naklonuj alebo skopíruj tento priečinok na disk.
2. V DSH otvor **Plugins → Add plugin** a vyber priečinok, alebo z agenta zavolaj
   `plugin_manager` s `action: install_bundle` a absolútnou cestou k priečinku.
3. Doplň prihlasovacie údaje (nižšie) a reštartuj DSH, ak sa nástroje neobjavia hneď.

Predpoklady: macOS/Linux s Homebrew `mariadb` (alebo `mysql`) klientom v `PATH` či na známej ceste,
bežiaca MariaDB s databázou digiKam a prístup k `~/Library/Preferences/digikamrc` (nepovinné, iba na čítanie).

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

- `digikam_fix` je predvolene **dry-run**; reálna zmena chce `confirm: true`.
- Ak beží digiKam, nástroj zápis odmietne (`allowWhileRunning: true` ho obíde) — digiKam by
  mohol zmeny prepísať v pamäti.
- Pred každým zápisom vznikne záloha core schémy do `backupDir` (predvolene `~/.dsh/digikam-backups`).
- `digikam_sql` púšťa iba čítacie príkazy a jeden statement na volanie.

## Ako to funguje

- Číta digiKam schému 9.x: `Images`, `ImageInformation`, `Albums`, `AlbumRoots`, `Tags`, `TagsTree`,
  `ImageTags`, `ImageComments`, `ImageMetadata`, `ImagePositions`, `Identities`…
- Cesta k albumu sa skladá z `AlbumRoots` (lokálny koreň = `specificPath`, výmenný = `/Volumes/<label>`)
  a `Albums.relativePath`; odpojený disk sa hlási ako nepripojený, nie ako 54-tisíc chýbajúcich súborov.
- Farba a pick label sú v digiKam interné štítky (`Color Label …`, `Pick Label …`), nástroj ich tak aj zapisuje.
- Štítky sa pri hľadaní rozbaľujú cez closure tabuľku `TagsTree`.

## Obmedzenia

- Nie je to náhrada digiKam skenera: po zásahu do DB spusti v digiKam rescan, ak sa zmena neprejaví.
- Mazanie chýbajúcich súborov pracuje s aktuálne pripojenými koreňmi; odpojený disk sa preskočí.
- Duplicitné hashe sa iba reportujú, automaticky sa nezmazujú.
- Zaručené je testované na macOS + MariaDB 13 + digiKam 9.2; MySQL 8 by malo fungovať tiež.

## English summary

DeepSeek Harness tools for a digiKam library stored in MariaDB/MySQL. They shell out to the
Homebrew `mariadb` client, so no Node database driver is bundled. Tools: status, search, single-item
details, tags, albums, health checks, read-only SQL, and guarded repairs (metadata updates, pruning
rows for deleted files, orphan cleanup, rebuilding the tag tree). Every write is a dry run unless
`confirm: true`, is refused while digiKam is running, and is preceded by a core-schema backup.
The database password is read from `DIGIKAM_DB_PASSWORD` in `~/.dsh/.env` or from the plugin config.

## Licencia

MIT — see [LICENSE](LICENSE).
