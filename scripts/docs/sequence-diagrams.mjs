import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The Markdown files in a folder and its subfolders. Installed packages, builds and hidden folders are left out. */
export function markdownFiles(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) {
      return entry.name.startsWith('.') || ['node_modules', 'dist'].includes(entry.name) ? [] : markdownFiles(join(folder, entry.name));
    }
    return entry.isFile() && entry.name.endsWith('.md') ? [join(folder, entry.name)] : [];
  });
}

/**
 * The lines of a page's Mermaid sequence diagrams that Mermaid can't read, so that the page shows an error instead of
 * the diagram: a `;` inside a text, which ends the statement there, and a note over more than two participants.
 */
export function sequenceDiagramFaults(markdown) {
  const faults = [];
  for (const block of markdown.matchAll(/^([ \t]*)(`{3,}|~{3,})[ \t]*mermaid[^\n]*\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm)) {
    const lines = block[3].split('\n').map(line => line.trim());
    if (!lines.some(line => /^sequenceDiagram\b/.test(line))) continue;
    const first = markdown.slice(0, block.index).split('\n').length + 1;
    lines.forEach((line, index) => {
      if (line.startsWith('%%')) return;
      // `#59;` and `#quot;` are characters. A `;` at the end of a line only ends the statement.
      if (/;/.test(line.replace(/#\w+;/g, '').replace(/;+$/, ''))) {
        faults.push({ line: first + index, fault: 'a ";" ends the text of a sequence diagram; write #59; instead' });
      }
      if (/^note\s+over\s+[^:,]*,[^:,]*,/i.test(line)) {
        faults.push({ line: first + index, fault: 'a note can span two participants at most; name the first and the last' });
      }
    });
  }
  return faults;
}
