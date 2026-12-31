import React, { useState, useRef, useCallback } from 'react';
import { importFile, type ImportFileResult } from '../../api.js';
import { useModalDismiss } from './useModalDismiss.js';
import { Check, File, FileCode, FileImage, FileSpreadsheet, FileText, Minus, Network, X } from 'lucide-react';
import { Note } from '../ds/Note.js';
import { pressable } from '../../lib/pressable.js';
import { formatNumber } from '../../lib/format.js';
import { formatBytes } from '../../hooks.js';

interface ImportFilesModalProps {
  open: boolean;
  onClose: () => void;
  contextGraphId: string;
  contextGraphName?: string;
}

interface QueuedFile {
  file: File;
  id: string;
}

type UploadStatus = 'idle' | 'uploading' | 'done' | 'error';

interface UploadResult {
  fileName: string;
  status: 'success' | 'skipped' | 'error';
  triplesWritten?: number;
  error?: string;
  /** Stored but not read, because the node has no document converter. */
  needsConverter?: boolean;
}

/** What a node reads only with a document converter: MARKITDOWN_CONTENT_TYPES in the CLI package. */
const CONVERTER_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv', 'text/html', 'application/epub+zip', 'application/xml', 'text/xml',
]);

const SUPPORTED_EXTENSIONS = '.md, .docx, .pdf, .txt, .csv, .json, .ttl, .rdf, .owl, .py, .ts, .js, .tsx, .jsx, .java, .go, .rs, .c, .cpp, .html, .xml, .yaml, .yml';

function fileIcon(name: string): React.ReactNode {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (['md', 'txt', 'pdf', 'docx', 'doc'].includes(ext)) return <FileText size={14} />;
  if (['csv', 'json', 'xml', 'yaml', 'yml'].includes(ext)) return <FileSpreadsheet size={14} />;
  if (['ttl', 'rdf', 'owl'].includes(ext)) return <Network size={14} />;
  if (['py', 'ts', 'js', 'tsx', 'jsx', 'java', 'go', 'rs', 'c', 'cpp'].includes(ext)) return <FileCode size={14} />;
  if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return <FileImage size={14} />;
  return <File size={14} />;
}

export function ImportFilesModal({ open, onClose, contextGraphId, contextGraphName }: ImportFilesModalProps) {
  const [files, setFiles] = useState<QueuedFile[]>([]);
  const [extractKnowledge] = useState(true);
  const [storeOriginals] = useState(true);
  const [status, setStatus] = useState<UploadStatus>('idle');
  const [currentFile, setCurrentFile] = useState(0);
  const [results, setResults] = useState<UploadResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const addFiles = useCallback((newFiles: FileList | File[]) => {
    const arr = Array.from(newFiles);
    setFiles(prev => {
      const existing = new Set(prev.map(f => `${f.file.name}:${f.file.size}`));
      const unique = arr.filter(f => !existing.has(`${f.name}:${f.size}`));
      return [...prev, ...unique.map(f => ({ file: f, id: `${f.name}-${f.size}-${Date.now()}` }))];
    });
  }, []);

  const removeFile = (id: string) => {
    setFiles(prev => prev.filter(f => f.id !== id));
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (e.dataTransfer.files.length > 0) {
      addFiles(e.dataTransfer.files);
    }
  };

  const handleImport = async () => {
    if (files.length === 0) return;

    setStatus('uploading');
    setCurrentFile(0);
    setResults([]);
    setError(null);

    const uploadResults: UploadResult[] = [];

    for (let i = 0; i < files.length; i++) {
      setCurrentFile(i);
      const { file } = files[i];
      const sanitized = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const assertionName = `${Date.now().toString(36)}-${i}-${sanitized}`;

      try {
        const result: ImportFileResult = await importFile(assertionName, contextGraphId, file);
        const triples = result.extraction.tripleCount ?? result.extraction.triplesWritten;
        uploadResults.push({
          fileName: file.name,
          status: result.extraction.status === 'completed' ? 'success' :
                  result.extraction.status === 'skipped' ? 'skipped' : 'error',
          triplesWritten: triples,
          error: result.extraction.error,
          needsConverter: result.extraction.status === 'skipped' && CONVERTER_TYPES.has(result.detectedContentType),
        });
      } catch (err: any) {
        uploadResults.push({
          fileName: file.name,
          status: 'error',
          error: err?.message ?? 'Upload failed',
        });
      }
    }

    setResults(uploadResults);
    setCurrentFile(files.length);

    const hasErrors = uploadResults.some(r => r.status === 'error');
    setStatus(hasErrors ? 'error' : 'done');
  };

  const handleClose = () => {
    if (status === 'uploading') return;
    setFiles([]);
    setResults([]);
    setStatus('idle');
    setError(null);
    setCurrentFile(0);
    onClose();
  };

  // Esc-to-close + Tab focus-trap + focus-restore, same as Create/Join.
  // `handleClose` already no-ops while an import is in flight, so Esc and
  // backdrop-click both inherit that guard.
  const { dialogRef, onBackdropClick } = useModalDismiss(open, handleClose);

  if (!open) return null;

  const totalTriples = results.reduce((sum, r) => sum + (r.triplesWritten ?? 0), 0);
  const successCount = results.filter(r => r.status === 'success').length;
  const skippedCount = results.filter(r => r.status === 'skipped').length;
  const errorCount = results.filter(r => r.status === 'error').length;
  const needConverterCount = results.filter(r => r.needsConverter).length;

  return (
    <div className="v10-modal-overlay" onClick={onBackdropClick} role="presentation">
      <div
        className="v10-modal-box ds-overlay v10-import-box"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dkg-import-modal-title"
      >
        {/* Header is a flex row so the × sits inline in the header flow
            (no absolute positioning — `.v10-modal-box` is position:static,
            so an absolutely-positioned button would anchor to the overlay
            viewport instead of the modal; see #959 Codex review). */}
        <div
          className="v10-modal-header v10-modal-header-row"
        >
          <div className="v10-modal-heading">
            <div id="dkg-import-modal-title" className="v10-modal-title">Import to Working Memory</div>
            <div className="v10-modal-subtitle">
              {contextGraphName
                ? <>Upload files to <strong>{contextGraphName}</strong> — your agent will extract structured knowledge.</>
                : <>Upload files — your agent will extract structured knowledge and add it to working memory.</>
              }
            </div>
          </div>
          <button
            type="button"
            className="v10-modal-close ds-btn ds-ghost ds-icon"
            onClick={handleClose}
            disabled={status === 'uploading'}
            aria-label="Close import dialog"
            title="Close (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        <div className="v10-modal-body">
          {error && <div role="alert" className="v10-modal-error ds-card-nested">{error}</div>}

          {status === 'idle' && (
            <>
              <div
                className={`v10-import-dropzone ds-card ${dragOver ? 'drag-over' : ''}`}
                role="button" aria-label="Choose files to import" {...pressable(() => inputRef.current?.click())}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                <div className="v10-import-dropzone-label">
                  Drag files here, or click to browse
                </div>
                <div className="v10-import-dropzone-hint v10-import-hint-gap">
                  Your agent will extract structured knowledge and add it to working memory.
                </div>
                <div className="v10-import-dropzone-hint v10-import-hint-wide">
                  Supported: {SUPPORTED_EXTENSIONS}
                </div>
                <input
                  ref={inputRef}
                  type="file"
                  multiple
                  className="v10-import-file-input"
                  onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }}
                />
              </div>

              {files.length > 0 && (
                <>
                  <div className="v10-import-file-list ds-card-nested">
                    {files.map((f) => (
                      <div key={f.id} className="v10-import-file-item">
                        <span className="v10-import-file-icon">{fileIcon(f.file.name)}</span>
                        <span className="v10-import-file-name">{f.file.name}</span>
                        <span className="v10-import-file-size">{formatBytes(f.file.size)}</span>
                        <button type="button" className="ds-btn ds-ghost ds-sm ds-icon v10-import-file-remove" onClick={() => removeFile(f.id)} aria-label="Remove" title="Remove"><X size={14} /></button>
                      </div>
                    ))}
                  </div>
                  <div className="v10-import-lead">
                    {files.length} file{files.length !== 1 ? 's' : ''} selected, {formatBytes(files.reduce((s, f) => s + f.file.size, 0))} in total
                  </div>
                </>
              )}

              <div className="v10-form-divider" />
              <div className="v10-form-label v10-import-label">Import options <span className="v10-import-label-tag">(coming soon)</span></div>
              <label className="v10-import-option v10-import-option-off">
                <input type="checkbox" checked={storeOriginals} disabled readOnly />
                Store original files as Knowledge Assets
              </label>
              <label className="v10-import-option v10-import-option-off">
                <input type="checkbox" checked={extractKnowledge} disabled readOnly />
                Let agent extract structured knowledge from content
              </label>
            </>
          )}

          {status === 'uploading' && (
            <div className="v10-import-progress ds-card-nested">
              <div className="v10-import-status">
                Importing files… ({currentFile + 1} of {files.length})
              </div>
              <div className="v10-import-status-note">
                {files[currentFile]?.file.name ?? '…'}
              </div>
              <div className="v10-import-progress-bar">
                <div
                  className="v10-import-progress-fill"
                  style={{ width: `${((currentFile + 0.5) / files.length) * 100}%` }}
                />
              </div>
              <div className="v10-import-progress-text">
                {currentFile} of {files.length} files processed
              </div>
            </div>
          )}

          {(status === 'done' || status === 'error') && (
            <>
              <div
                className={`v10-import-result ${errorCount > 0 ? 'error' : 'success'}`}
                data-testid="import-result"
                data-import-status={errorCount > 0 ? 'error' : 'success'}
                data-import-triples={totalTriples}
              >
                {errorCount === 0 ? (
                  <>
                    {successCount > 0 && (
                      <>
                        Imported {successCount} file{successCount !== 1 ? 's' : ''}.
                        {totalTriples > 0 && <> Extracted <strong>{formatNumber(totalTriples)}</strong> triples (facts) into Working Memory.</>}
                      </>
                    )}
                    {skippedCount > 0 && (
                      <>
                        {successCount > 0 ? ' ' : ''}
                        Stored {skippedCount} file{skippedCount !== 1 ? 's' : ''} as source, but took no text from {skippedCount !== 1 ? 'them' : 'it'}.
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {successCount} file{successCount !== 1 ? 's' : ''} imported
                    {skippedCount > 0 && <>, {skippedCount} stored without extraction</>}
                    , {errorCount} failed.
                    {totalTriples > 0 && <> {formatNumber(totalTriples)} triples extracted.</>}
                  </>
                )}
              </div>

              {needConverterCount > 0 && (
                <Note className="v10-inset-note" role="status" data-testid="import-no-converter">
                  <span>
                    This node has no document converter. It needs one to read PDF, Word, PowerPoint, Excel, CSV, HTML, XML and EPUB
                    files. To add one, install <code>markitdown</code> with its pdf, docx, pptx and xlsx extras on the node's PATH,
                    restart the node and import the file{needConverterCount !== 1 ? 's' : ''} again.
                    {needConverterCount !== 1 ? ' The copies without text stay' : ' The copy without text stays'} in Working Memory.
                  </span>
                </Note>
              )}

              {results.length > 0 && (
                <div className="v10-import-file-list ds-card-nested v10-import-list-gap">
                  {results.map((r, i) => (
                    <div key={i} className="v10-import-file-item">
                      <span className="v10-import-file-icon">
                        {r.status === 'success' ? <Check size={14} /> : r.status === 'skipped' ? <Minus size={14} /> : <X size={14} />}
                      </span>
                      <span className="v10-import-file-name">{r.fileName}</span>
                      <span className={r.status === 'error' ? 'v10-import-file-size v10-import-file-size-error' : 'v10-import-file-size'}>
                        {r.status === 'success' && r.triplesWritten != null ? `${r.triplesWritten} triples` :
                         r.status === 'skipped' ? 'stored (no extraction)' :
                         r.error ?? 'failed'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="v10-modal-footer">
          {status === 'idle' && (
            <>
              <button className="v10-modal-btn ds-btn" onClick={handleClose}>Cancel</button>
              <button
                className="v10-modal-btn primary ds-btn ds-primary"
                onClick={handleImport}
                disabled={files.length === 0}
              >
                Start Import ({files.length} file{files.length !== 1 ? 's' : ''})
              </button>
            </>
          )}
          {status === 'uploading' && (
            <button className="v10-modal-btn ds-btn" disabled>Importing…</button>
          )}
          {(status === 'done' || status === 'error') && (
            <button className="v10-modal-btn primary ds-btn ds-primary" onClick={handleClose}>Done</button>
          )}
        </div>
      </div>
    </div>
  );
}
