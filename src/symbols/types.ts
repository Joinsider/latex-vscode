/** A single entry in the symbol palette. */
export interface SymbolEntry {
  /** LaTeX rendered as the preview tile by KaTeX, e.g. "\\alpha" or "\\frac{a}{b}". */
  tex: string;
  /** VS Code snippet inserted on click. Defaults to `tex`. Use $1, $2 for tab stops. */
  insert?: string;
  /** Category id, see CATEGORIES. */
  cat: string;
  /** Space-separated search keywords in German and English (lower case). */
  kw: string;
  /** Unicode character(s) the symbol looks like, so users can search for "≤". */
  uni?: string;
  /** Required package if not part of the LaTeX kernel, e.g. "amssymb". */
  pkg?: string;
  /** true if the symbol is used in text mode instead of math mode. */
  text?: boolean;
}

/** A multi-line template / environment snippet. */
export interface TemplateEntry {
  /** Short German label shown in the list. */
  label: string;
  /** Space-separated search keywords in German and English (lower case). */
  kw: string;
  /** VS Code snippet body (lines joined with \n). */
  body: string;
  /** Optional LaTeX rendered by KaTeX as a preview (math only). */
  preview?: string;
  /** Required package, if any. */
  pkg?: string;
}

export interface Category {
  id: string;
  label: string;
}
