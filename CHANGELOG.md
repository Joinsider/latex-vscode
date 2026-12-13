# Changelog

## 0.1.5

- Container räumen sich selbst auf: nach 30 Minuten ohne Build stoppt sich der Container und wird samt Volume entfernt (`texpod.container.idleMinutes`, 0 = nie)
- Beim Schließen des Fensters werden dessen Container gestoppt und entfernt (`texpod.container.stopOnExit`)
- Der Build-Zustand von latexmk (`.aux`, `.bbl`, `.fdb_latexmk` …) des letzten erfolgreichen Builds wird im Speicher der Extension gesichert und in neue Container eingespielt: meist genügt dann ein LaTeX-Lauf. Er wird nie aus dem Projektordner gelesen und nach 30 Tagen ohne Build gelöscht
- Container und benannte Volumes älterer Versionen werden beim ersten Build entfernt
- Neuer Befehl **TeX Pod: Alle Container aufräumen**: entfernt die Container aller Projekte, auf Wunsch auch den gespeicherten Build-Zustand
- Sicherheit: Container laufen ohne Netzwerk (`--network none`); abschaltbar mit `texpod.container.allowNetwork`
- Sicherheit: Container laufen ohne Linux-Capabilities (`--cap-drop ALL`, `no-new-privileges`) und mit Limits für Prozesse (512) und Speicher (4 GB); wo die Engine keine Limits setzen kann, ohne Limits
- Sicherheit: `texpod.containerEngine` und `texpod.container.allowNetwork` lassen sich nur noch in den Benutzereinstellungen setzen, nicht über die `.vscode/settings.json` eines Repositorys
- Sicherheit: In nicht vertrauenswürdigen Workspaces (Restricted Mode) bleibt die Extension aus
- Sicherheit: Der Export nach `.latex-build/` folgt keinen Links mehr und verwirft Dateinamen, die unter Windows aus dem Ordner führen könnten

## 0.1.4

- Nummern hinter `\label` und Verweisen: `\ref`/`\autoref`/`\cref` → `3.2`, `\eqref` → `(3.1)`, `\pageref` → `S. 17`, `\nameref` → Titel; unbekannte Labels zeigen `??`. Tooltip mit Typ, Seite und Titel (`texpod.referenceHints`)

## 0.1.3

- Abschnittsnummern aus dem PDF (z. B. `3.2`) als Inlay Hints vor den Überschriften im Editor, auch für `\include`-Kapitel und eigene Makros aus `texpod.outline.commands` (`texpod.sectionNumbers.editor`)
- Dieselben Nummern in der TeX-Pod-Gliederung (`texpod.sectionNumbers.outline`)
- Nach einem Neustart erscheinen die Nummern schon vor dem ersten Build, aus `.latex-build/`
- Ist die Extension *LaTeX Section Number Hints* aktiv, überlässt TeX Pod ihr die Hints im Editor

## 0.1.2

- `.toc` und `.aux` (inkl. `\include`-Kapitel) werden nach jedem Build nach `.latex-build/` exportiert, damit andere Extensions sie lesen können (`texpod.exportAuxFiles`, Standard an)

## 0.1.1

- Überarbeitetes Extension-Icon

## 0.1.0

Erste veröffentlichte Version.

- LaTeX-Build mit `latexmk` in einem dauerhaft laufenden Podman- oder Docker-Container, inkrementelle Übertragung ins Volume
- Unterstützung für macOS, Windows und Linux, TeX-Live-Images für arm64 und amd64
- PDF-Vorschau (pdf.js) mit SyncTeX in beide Richtungen, Vollbild und Dunkelmodus
- Fehler und Warnungen im Problems-Panel, Gliederung, Seitenzahl, Wortzahl (`texcount`), Seitenlimit
- Symbol- und Formel-Seitenleiste mit KaTeX-Vorschau
