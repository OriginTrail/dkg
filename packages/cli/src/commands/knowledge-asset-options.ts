import type { Command } from 'commander';
import type { KnowledgeAssetShareJobState, PreSignedAuthorAttestationPayload } from '../api-client.js';
import { loadRdfFromInput, loadStructuredFile, type ActionOpts } from '../cli-helpers.js';
import { parseOptionalPositiveInteger } from '../cli-option-parsers.js';

export const SHARE_JOB_STATES: readonly KnowledgeAssetShareJobState[] = [
  'queued',
  'running',
  'failed_retrying',
  'succeeded',
  'failed',
];

export function requiredContextGraphId(opts: ActionOpts): string {
  const contextGraphId = opts.contextGraphId ?? opts.contextGraph;
  if (!contextGraphId) throw new Error('Missing required option: -c, --context-graph-id <id>');
  return String(contextGraphId);
}

export function subGraphName(opts: ActionOpts): string | undefined {
  const value = opts.subGraphName ?? opts.subGraph;
  return value === undefined ? undefined : String(value);
}

export function inputFilePath(opts: ActionOpts): string | undefined {
  const value = opts.inputFile ?? opts.file;
  return value === undefined ? undefined : String(value);
}

export function hasQuadInput(opts: ActionOpts): boolean {
  return Boolean(
    inputFilePath(opts) ||
      opts.triples ||
      opts.subject ||
      opts.predicate ||
      opts.object,
  );
}

export async function loadWritableInput(opts: ActionOpts) {
  return loadRdfFromInput({ ...opts, file: inputFilePath(opts) }, '');
}

function parsePreSignedAuthorAttestation(raw: unknown): PreSignedAuthorAttestationPayload | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = String(raw);
  try {
    return JSON.parse(value) as PreSignedAuthorAttestationPayload;
  } catch {
    return loadStructuredFile(value) as PreSignedAuthorAttestationPayload;
  }
}

export function parseFinalizeAuthorOptions(opts: ActionOpts): {
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
  schemeVersion?: number;
} {
  const authorAgentAddress =
    opts.authorAgentAddress === undefined || opts.authorAgentAddress === ''
      ? undefined
      : String(opts.authorAgentAddress);
  const hasPreSignedAuthorAttestation =
    opts.preSignedAuthorAttestation !== undefined &&
    opts.preSignedAuthorAttestation !== null &&
    opts.preSignedAuthorAttestation !== '';
  if (authorAgentAddress && hasPreSignedAuthorAttestation) {
    throw new Error('--author-agent-address and --pre-signed-author-attestation are mutually exclusive');
  }
  const schemeVersion = parseOptionalPositiveInteger(opts.schemeVersion, '--scheme-version');
  const preSignedAuthorAttestation = parsePreSignedAuthorAttestation(opts.preSignedAuthorAttestation);
  return {
    ...(authorAgentAddress ? { authorAgentAddress } : {}),
    ...(preSignedAuthorAttestation ? { preSignedAuthorAttestation } : {}),
    ...(schemeVersion !== undefined ? { schemeVersion } : {}),
  };
}

export function parseShareJobStates(raw: unknown): KnowledgeAssetShareJobState[] | undefined {
  if (raw === undefined) return undefined;
  const states = String(raw)
    .split(',')
    .map((state) => state.trim())
    .filter(Boolean);
  const invalid = states.filter((state) => !SHARE_JOB_STATES.includes(state as KnowledgeAssetShareJobState));
  if (invalid.length > 0) {
    throw new Error(`Invalid share job state: ${invalid.join(', ')}. Allowed: ${SHARE_JOB_STATES.join(', ')}`);
  }
  return states as KnowledgeAssetShareJobState[];
}

export function addContextGraphOption(command: Command): Command {
  return command
    .option('-c, --context-graph-id <id>', 'Target context graph')
    .option('--context-graph <id>', 'Deprecated alias for --context-graph-id');
}

export function addSubGraphOption(command: Command): Command {
  return command
    .option('--sub-graph-name <name>', 'Target registered sub-graph inside the context graph')
    .option('--sub-graph <name>', 'Deprecated alias for --sub-graph-name');
}

export function addQuadInputOptions(command: Command): Command {
  return command
    .option('-f, --input-file <path>', 'Path to RDF input file for local payload quads')
    .option('--file <path>', 'Deprecated alias for --input-file')
    .option('--format <format>', 'Input RDF format override for --input-file')
    .option('--triples <json>', 'JSON array of {subject,predicate,object,graph?} quads')
    .option('--subject <iri>', 'Single-quad subject IRI')
    .option('--predicate <iri>', 'Single-quad predicate IRI')
    .option('--object <term>', 'Single-quad object literal or IRI');
}

export function addFinalizeAuthorOptions(command: Command): Command {
  return command
    .option('--author-agent-address <address>', 'Author agent EVM address for the seal')
    .option('--pre-signed-author-attestation <json-or-path>', 'Pre-signed AuthorAttestation JSON or file')
    .option('--scheme-version <n>', 'Author attestation scheme version');
}
