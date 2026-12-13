# TeX Pod – LaTeX mit Podman für VS Code

Baut LaTeX-Projekte in einem **Podman- oder Docker-Container** (TeX Live) und zeigt das PDF live neben dem Editor oder als Vollbild. Eine lokale TeX-Installation ist nicht nötig.

## Funktionen

| | |
|---|---|
| **Build im Container** | Ein Container pro Projekt, der zwischen den Builds weiterläuft und sich nach 30 Minuten ohne Build (`texpod.container.idleMinutes`) bzw. beim Schließen des Fensters selbst entfernt; mit ihm verschwindet auch sein Volume. Das Projekt liegt in diesem Volume der Engine (schnelles Dateisystem in der VM, keine langsamen Bind-Mounts). Den Build-Zustand (`.aux`, `.bbl`, `.fdb_latexmk` …) des letzten erfolgreichen Builds speichert die Extension in ihrem eigenen Speicher und spielt ihn in neue Container ein, so genügt danach meist ein LaTeX-Lauf. Pro Build werden nur geänderte Dateien übertragen, `latexmk` arbeitet inkrementell. |
| **Auto-Build** | Beim Speichern (Standard) oder schon beim Tippen (`texpod.autoBuild = onChange`). Speichert man `kapitel/x.tex`, wird automatisch `main.tex` gebaut. |
| **PDF-Vorschau** | pdf.js-Ansicht rechts daneben oder als Vollbild (`⌘⌥F`). Behält beim Neuladen die Position, Zoom per ⌘+Mausrad, Dunkelmodus. |
| **SyncTeX** | `⌘`+Klick oder Doppelklick im PDF springt zur Quellzeile. `⌘⌥.` im Editor zeigt die aktuelle Zeile im PDF. |
| **Problems-Panel** | Fehler und Warnungen aus dem Log erscheinen an der richtigen Zeile der richtigen Datei (auch in `\input`-Dateien). |
| **Gliederung + Wortzahl** | Eigene Ansicht in der Seitenleiste (auch für eigene Makros wie `\Sec`). Seitenzahl und `texcount`-Wortzahl stehen in der Statusleiste. |
| **Seitenlimit** | `% !TeX maxpages = 4` in der Haupt-Datei (oder `texpod.maxPages`) warnt, sobald das PDF zu lang wird. |
| **Abschnittsnummern** | Die Nummer aus dem PDF steht grau vor jeder Überschrift im Editor (`\section{` **3.2** `Methodik}`) und in der Gliederung. Ebenso hinter `\label` und Verweisen (`\ref{fig:x}` **3.2**, `\eqref` **(3.1)**, `\pageref` **S. 17**). Funktioniert über `\include`-Kapitel hinweg und mit eigenen Makros. Stand ist immer der letzte Build; mit `texpod.autoBuild = onChange` aktualisiert sich alles schon beim Tippen. |
| **Hilfsdateien für andere Tools** | Nach jedem Build liegen `<job>.toc` und alle `.aux`-Dateien in `.latex-build/` neben der Haupt-Datei. Extensions wie *LaTeX Section Number Hints* finden dort die kompilierten Abschnittsnummern ohne Konfiguration. Abschaltbar mit `texpod.exportAuxFiles`; `.latex-build` gehört in die `.gitignore`. |
| **Symbole & Formeln** | Button links in der Activity Bar: rund 370 Symbole und 37 Vorlagen, Suche auf Deutsch, Englisch und per Unicode (`pfeil`, `summe`, `≤`), eigene Makros aus der Präambel und eine Live-Vorschau der Formel unter dem Cursor (KaTeX). Fehlende Pakete werden auf Wunsch per `\usepackage` ergänzt. |

Sprachfeatures (Autovervollständigung, `\ref`/`\cite`, Snippets) liefert **LaTeX Workshop**, das ebenfalls ohne lokales TeX funktioniert. TeX Pod schaltet dessen Auto-Build im Workspace ab, damit nicht doppelt gebaut wird.

## Tastenkürzel

| macOS | Windows / Linux | Aktion |
|---|---|---|
| `⌘⌥Enter` | `Strg+Alt+Enter` | Bauen |
| `⌘⌥.` | `Strg+Alt+.` | Aktuelle Zeile im PDF zeigen |
| `⌘⌥F` | `Strg+Alt+F` | Vorschau als Vollbild umschalten |
| `⌘⌥M` | `Strg+Alt+M` | Symbolsuche fokussieren |

In der PDF-Vorschau gilt `⌘` auf macOS und `Strg` auf Windows/Linux (Klick zur Quelle, Zoom).

## Voraussetzungen

Eine Container-Engine, **Podman** (empfohlen) oder **Docker**. TeX selbst muss nicht installiert sein.

| System | Installation |
|---|---|
| macOS | `brew install podman && podman machine init && podman machine start` (oder [Podman Desktop](https://podman-desktop.io)) |
| Windows | [Podman Desktop](https://podman-desktop.io) bzw. `winget install RedHat.Podman`, danach `podman machine init` und `podman machine start` (WSL 2) |
| Linux | Paket `podman` der Distribution, z. B. `sudo apt install podman` oder `sudo dnf install podman`. Es ist keine Machine nötig. |

**Docker statt Podman:** `"texpod.containerEngine": "docker"` setzen. Unter Linux muss der Benutzer in der Gruppe `docker` sein.

Die CLI wird im `PATH` und an den üblichen Installationsorten gesucht. Wird sie nicht gefunden, den vollen Pfad in `texpod.containerEngine` eintragen. Hinweis zu Linux: VS Code als **Flatpak** kann keine Programme des Host-Systems starten. Dafür die `.deb`/`.rpm`-Version oder Snap verwenden.

Das TeX-Live-Image wird beim ersten Build automatisch geladen, falls es fehlt (mehrere GB).

## Images: arm64 oder amd64

Einstellung `texpod.imageProfile`, Befehl **TeX Pod: Image wählen** oder Klick auf `arm64`/`amd64` in der Statusleiste:

| Profil | Image (Standard) | Plattform |
|---|---|---|
| `auto` (Standard) | je nach Rechner eines der beiden unten | native Architektur |
| `arm64` | `docker.io/texlive/texlive:latest` (offizielles TeX Live, Debian) | `linux/arm64`, nativ auf Apple Silicon und ARM-Linux/-Windows |
| `amd64` | `ghcr.io/xu-cheng/texlive-alpine:20261001` | `linux/amd64`, nativ auf Intel/AMD, auf Apple Silicon emuliert |
| `custom` | `texpod.image` | `texpod.platform` |

Die Images pro Profil lassen sich mit `texpod.images.arm64` und `texpod.images.amd64` ändern. Bei einem Wechsel wird der Container neu erstellt und die alten Hilfsdateien werden verworfen.

## Beispiel: Workspace-Einstellungen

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
code --install-extension texpod-<version>.vsix
npx vsce publish   # Veröffentlichung im Marketplace (Publisher "Joinside")
```

F5 startet einen Extension Development Host.

### Aufbau

```
src/extension.ts     Aktivierung, Befehle, Statusleiste, Auto-Build
src/container.ts     Container pro Projekt, Podman oder Docker (run -d / exec)
src/sync.ts, tar.ts  Inkrementelle Übertragung ins Volume (eigener tar-Writer, per stdin)
src/stateCache.ts    Build-Zustand von latexmk für neue Container sichern und einspielen
src/builder.ts       Build-Queue, latexmk, PDF/Log holen, Diagnostics, texcount
src/logParser.ts     TeX-Log → Fehler/Warnungen/Seitenzahl
src/synctex.ts       synctex view/edit im Container
src/preview.ts       Webview-Panel (Host-Seite), src/webview/preview.ts (pdf.js)
src/outline.ts       Gliederung
src/symbolsView.ts   Symbol-Seitenleiste (Host-Seite), src/webview/symbols.ts (KaTeX)
src/texScan.ts       Makros, Pakete, Farben, Formel unter dem Cursor
src/symbols/         Symbol- und Vorlagendaten
```
