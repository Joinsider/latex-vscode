# Changelog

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
