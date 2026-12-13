# Changelog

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
