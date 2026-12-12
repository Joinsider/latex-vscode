# TeX Pod – LaTeX mit Podman für VS Code

Baut LaTeX-Projekte in einem **Podman-Container** (TeX Live) und zeigt das PDF live neben dem Editor oder als Vollbild. Eine lokale TeX-Installation ist nicht nötig.

## Funktionen

| | |
|---|---|
| **Build im Container** | Ein dauerhaft laufender Container pro Projekt, das Projekt liegt in einem Podman-Volume (schnelles VM-Dateisystem, wie bei `build-fast.sh`). Pro Build werden nur geänderte Dateien übertragen, `latexmk` arbeitet inkrementell. |
| **Auto-Build** | Beim Speichern (Standard) oder schon beim Tippen (`texpod.autoBuild = onChange`). Speichert man `kapitel/x.tex`, wird automatisch `main.tex` gebaut. |
| **PDF-Vorschau** | pdf.js-Ansicht rechts daneben oder als Vollbild (`⌘⌥F`). Behält beim Neuladen die Position, Zoom per ⌘+Mausrad, Dunkelmodus. |
| **SyncTeX** | `⌘`+Klick oder Doppelklick im PDF springt zur Quellzeile. `⌘⌥.` im Editor zeigt die aktuelle Zeile im PDF. |
| **Problems-Panel** | Fehler und Warnungen aus dem Log erscheinen an der richtigen Zeile der richtigen Datei (auch in `\input`-Dateien). |
| **Gliederung + Wortzahl** | Eigene Ansicht in der Seitenleiste (auch für eigene Makros wie `\Sec`). Seitenzahl und `texcount`-Wortzahl stehen in der Statusleiste. |
| **Seitenlimit** | `% !TeX maxpages = 4` in der Haupt-Datei (oder `texpod.maxPages`) warnt, sobald das PDF zu lang wird. |
| **Symbole & Formeln** | Button links in der Activity Bar: rund 370 Symbole und 37 Vorlagen, Suche auf Deutsch, Englisch und per Unicode (`pfeil`, `summe`, `≤`), eigene Makros aus der Präambel und eine Live-Vorschau der Formel unter dem Cursor (KaTeX). Fehlende Pakete werden auf Wunsch per `\usepackage` ergänzt. |

Sprachfeatures (Autovervollständigung, `\ref`/`\cite`, Snippets) liefert **LaTeX Workshop**, das ebenfalls ohne lokales TeX funktioniert. TeX Pod schaltet dessen Auto-Build im Workspace ab, damit nicht doppelt gebaut wird.

## Tastenkürzel

| Kürzel (macOS) | Aktion |
|---|---|
| `⌘⌥Enter` | Bauen |
| `⌘⌥.` | Aktuelle Zeile im PDF zeigen |
| `⌘⌥F` | Vorschau als Vollbild umschalten |
| `⌘⌥M` | Symbolsuche fokussieren |

## Voraussetzungen

- Podman (macOS: `brew install podman && podman machine init && podman machine start`)
- Das TeX-Live-Image wird beim ersten Build automatisch geladen, falls es fehlt (mehrere GB).

## Images: arm64 oder amd64

Einstellung `texpod.imageProfile`, Befehl **TeX Pod: Image wählen** oder Klick auf `arm64`/`amd64` in der Statusleiste:

| Profil | Image (Standard) | Plattform |
|---|---|---|
| `auto` (Standard) | je nach Rechner eines der beiden unten | native Architektur |
| `arm64` | `docker.io/texlive/texlive:latest` (offizielles TeX Live, Debian) | `linux/arm64`, nativ auf Apple Silicon |
| `amd64` | `ghcr.io/xu-cheng/texlive-alpine:20261001` (wie `build-fast.sh`) | `linux/amd64`, nativ auf Intel/AMD, auf Apple Silicon emuliert |
| `custom` | `texpod.image` | `texpod.platform` |

Die Images pro Profil lassen sich mit `texpod.images.arm64` und `texpod.images.amd64` ändern. Bei einem Wechsel wird der Container neu erstellt und die alten Hilfsdateien werden verworfen.

## Empfohlene Workspace-Einstellungen (Beispiel Spickzettel)

```jsonc
// .vscode/settings.json
{
  "texpod.outline.commands": { "section": 2, "Sec": 2, "U": 3 }
}
```

und in `main.tex`:

```latex
% !TeX maxpages = 4
```

## Entwicklung

```sh
npm install
npm run build      # bündelt nach dist/
npm run package    # erzeugt texpod-<version>.vsix
code --install-extension texpod-0.1.0.vsix
```

F5 startet einen Extension Development Host.

### Aufbau

```
src/extension.ts     Aktivierung, Befehle, Statusleiste, Auto-Build
src/container.ts     Podman-Container pro Projekt (run -d / exec)
src/sync.ts, tar.ts  Inkrementelle Übertragung ins Volume (eigener tar-Writer, per stdin)
src/builder.ts       Build-Queue, latexmk, PDF/Log holen, Diagnostics, texcount
src/logParser.ts     TeX-Log → Fehler/Warnungen/Seitenzahl
src/synctex.ts       synctex view/edit im Container
src/preview.ts       Webview-Panel (Host-Seite), src/webview/preview.ts (pdf.js)
src/outline.ts       Gliederung
src/symbolsView.ts   Symbol-Seitenleiste (Host-Seite), src/webview/symbols.ts (KaTeX)
src/texScan.ts       Makros, Pakete, Farben, Formel unter dem Cursor
src/symbols/         Symbol- und Vorlagendaten
```
