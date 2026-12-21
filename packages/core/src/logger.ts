import { Console } from 'node:console';
import { randomUUID } from 'node:crypto';
import { currentTraceIds } from './telemetry-api.js';

export type OperationName = 'publish' | 'update' | 'query' | 'resolve' | 'connect' | 'sync' | 'system' | 'share' | 'publishFromSWM' | 'gossip' | 'ka-update' | 'reconstruct' | 'init' | 'verify' | 'migrate-swm-attr';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = typeof LOG_LEVELS[number];

export function normalizeLogLevel(level: string): LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(level)
    ? level as LogLevel
    : 'info';
}

export interface OperationContext {
  operationId: string;
  operationName: OperationName;
  /** The originating node's operation ID, present when this operation was triggered by a remote message. */
  sourceOperationId?: string;
}

/**
 * The canonical structured log record emitted on every Logger call. This is
 * the single shape that flows to any configured sink. The daemon uses it for
 * remote shippers (syslog, OTLP) and its file-backed local debug path.
 * Keep it stable — redaction and the exporters consume it.
 */
export interface LogRecord<Level extends string = string> {
  /**
   * Kept string-typed for source compatibility with published callers and
   * serialized records. Logger-created records use CanonicalLogRecord.
   */
  level: Level;
  operationName: string;
  operationId: string;
  sourceOperationId?: string;
  module: string;
  message: string;
  /** Hex W3C trace/span id of the active span when logged (when a span is recording), for trace↔log correlation. */
  traceId?: string;
  spanId?: string;
}

export type CanonicalLogRecord = LogRecord<LogLevel>;

export type LogSink = (entry: CanonicalLogRecord) => void;

export interface LogRecordFormatOptions {
  timestamp?: Date;
  timestampStyle?: 'local' | 'iso-bracketed';
  includeLevel?: boolean;
  trailingNewline?: boolean;
}

/**
 * Canonical text rendering for structured log records. Callers select the
 * timestamp and level decorations required by their existing output surface;
 * the operation/source/module/message layout stays owned here.
 */
export function formatLogRecord(
  record: LogRecord,
  options: LogRecordFormatOptions = {},
): string {
  const timestamp = options.timestamp ?? new Date();
  const renderedTimestamp = options.timestampStyle === 'iso-bracketed'
    ? `[${timestamp.toISOString()}]`
    : formatTimestamp(timestamp);
  const source = record.sourceOperationId
    ? ` [from:${record.sourceOperationId}]`
    : '';
  const level = options.includeLevel
    ? ` [${record.level.toUpperCase()}]`
    : '';
  const newline = options.trailingNewline ? '\n' : '';
  return (
    `${renderedTimestamp} ${record.operationName} ${record.operationId}` +
    `${source} [${record.module}] ${record.message}${level}${newline}`
  );
}

/**
 * Structured logger that prefixes every message with a timestamp,
 * operation name, and operation ID for cross-node log correlation.
 *
 * Format: YYYY-MM-DD HH:MM:SS <operationName> <operationId> "<message>"
 */
export class Logger {
  private static sink: LogSink | null = null;
  private static output?: Console;

  // Redirected stdio can fail asynchronously (for example, a WAL warning
  // on a full disk). Node's Console handles the stream error for each write
  // without installing a permanent process-wide error listener.
  private static consoleOutput(): Console {
    return Logger.output ??= new Console({ stdout: process.stdout, stderr: process.stderr, ignoreErrors: true });
  }
  private readonly prefix: string;

  static setSink(sink: LogSink | null): void {
    Logger.sink = sink;
  }

  constructor(private readonly moduleName: string) {
    this.prefix = moduleName;
  }

  /**
   * Build the structured record and hand it to the sink. Attaches the active
   * span's trace/span id when one is recording (no-op/empty otherwise), so logs
   * emitted inside an instrumented boundary correlate to its trace.
   */
  private emit(level: LogLevel, ctx: OperationContext, message: string): void {
    if (!Logger.sink) return;
    Logger.sink({
      level,
      operationName: ctx.operationName,
      operationId: ctx.operationId,
      sourceOperationId: ctx.sourceOperationId,
      module: this.moduleName,
      message,
      ...currentTraceIds(),
    });
  }

  debug(ctx: OperationContext, message: string): void {
    this.emit('debug', ctx, message);
  }

  info(ctx: OperationContext, message: string): void {
    Logger.consoleOutput().info('%s', this.format('info', ctx, message));
    this.emit('info', ctx, message);
  }

  warn(ctx: OperationContext, message: string): void {
    Logger.consoleOutput().warn('%s', this.format('warn', ctx, message));
    this.emit('warn', ctx, message);
  }

  error(ctx: OperationContext, message: string): void {
    Logger.consoleOutput().error('%s', this.format('error', ctx, message));
    this.emit('error', ctx, message);
  }

  private format(level: LogLevel, ctx: OperationContext, message: string): string {
    return formatLogRecord({
      level,
      operationName: ctx.operationName,
      operationId: ctx.operationId,
      sourceOperationId: ctx.sourceOperationId,
      module: this.prefix,
      message,
    }, {
      includeLevel: level === 'warn' || level === 'error',
      trailingNewline: false,
    });
  }
}

function formatTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

export function createOperationContext(operationName: OperationName, sourceOperationId?: string): OperationContext {
  return { operationId: randomUUID(), operationName, sourceOperationId };
}
