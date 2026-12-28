/**
 * Real files through the converter that turns documents into Markdown.
 *
 * It needs the converter itself, on the PATH or built with
 * `pnpm --filter @origintrail-official/dkg markitdown:build`, and fails without
 * it. What the node does with the Markdown is in `import-file-integration.part-*`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { ExtractionPipelineRegistry } from '@origintrail-official/dkg-core';
import { MarkItDownConverter, isMarkItDownAvailable } from '../src/extraction/index.js';

let directory: string;
const registry = new ExtractionPipelineRegistry();

beforeAll(async () => {
  if (!isMarkItDownAvailable()) throw new Error('No document converter: run "pnpm --filter @origintrail-official/dkg markitdown:build" first');
  registry.register(new MarkItDownConverter());
  directory = await mkdtemp(join(tmpdir(), 'dkg-document-conversion-'));
});

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function convert(name: string, contentType: string, content: string | Buffer): Promise<string> {
  const filePath = join(directory, name);
  await writeFile(filePath, content);
  return (await registry.get(contentType)!.extract({ filePath, contentType, agentDid: 'did:dkg:agent:0xTest' })).mdIntermediate;
}

/** A ZIP file whose entries are stored as they are. */
function zip(entries: Record<string, string>): Buffer {
  const files: Buffer[] = [];
  const directoryRecords: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const path = Buffer.from(name);
    const data = Buffer.from(text);
    // Version, flags, method, time, date (1 January 1980), checksum, both sizes, name length, extra length.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    files.push(Buffer.from('PK\x03\x04', 'latin1'), common, path, data);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directoryRecords.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, path);
    offset += 30 + path.length + data.length;
  }
  const records = Buffer.concat(directoryRecords);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(records.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, records, end]);
}

function docx(heading: string, text: string): Buffer {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const office = 'http://schemas.openxmlformats.org';
  return zip({
    '[Content_Types].xml': `${xml}<Types xmlns="${office}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
    '_rels/.rels': `${xml}<Relationships xmlns="${office}/package/2006/relationships"><Relationship Id="rId1" Type="${office}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `${xml}<Relationships xmlns="${office}/package/2006/relationships"><Relationship Id="rId1" Type="${office}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'word/styles.xml': `${xml}<w:styles xmlns:w="${office}/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    'word/document.xml': `${xml}<w:document xmlns:w="${office}/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${heading}</w:t></w:r></w:p><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  });
}

function pdf(text: string): Buffer {
  const page = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${file}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1');
}

describe('document conversion', () => {
  it('reads the text of a PDF', async () => {
    expect(await convert('report.pdf', 'application/pdf', pdf('Turbine inspection report'))).toContain('Turbine inspection report');
  });

  it('reads the headings and the text of a Word document', async () => {
    const markdown = await convert('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      docx('Turbine inspection', 'All blades passed.'));
    expect(markdown).toMatch(/^# Turbine inspection$/m);
    expect(markdown).toContain('All blades passed.');
  });

  it('turns HTML into Markdown without its tags', async () => {
    const markdown = await convert('page.html', 'text/html',
      '<html><body><h1>Research Paper</h1><p>About <strong>knowledge graphs</strong>, čćž 日本語.</p><ul><li>Working Memory</li></ul></body></html>');
    expect(markdown).toMatch(/^# Research Paper$/m);
    expect(markdown).toContain('**knowledge graphs**, čćž 日本語.');
    expect(markdown).toMatch(/^[*-] Working Memory$/m);
    expect(markdown).not.toContain('<');
  });

  it('turns a CSV file into a table', async () => {
    const markdown = await convert('people.csv', 'text/csv', 'Name,Role\nAlice,Researcher\nBob,Validator\n');
    expect(markdown).toMatch(/\|\s*Alice\s*\|\s*Researcher\s*\|/);
    expect(markdown).toMatch(/\|\s*Bob\s*\|\s*Validator\s*\|/);
  });

  it('gives nothing for an empty file', async () => {
    expect(await convert('empty.html', 'text/html', '')).toBe('');
  });

  it('fails with the converter\'s own message for a file that it cannot read', async () => {
    const noise = Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * index * 73 + 129) % 256));
    await expect(convert('broken.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', noise))
      .rejects.toThrow(/MarkItDown conversion failed: \S/);
  });
});
