import type { RoutePlugin } from '@origintrail-official/dkg/daemon/plugin-api';
import { createHandler } from './handler.js';
import { coreSchema } from './schema.js';
import { validateExtensionAgainstCore, type KafkaPluginExtension } from './extension.js';

export { coreSchema, CORE_FIELDS } from './schema.js';
export type { CoreFields } from './schema.js';
export { buildKa, mergeAugmentFragment } from './ka-builder.js';
export type { KafkaStreamKa } from './ka-builder.js';
export {
  validateExtensionAgainstCore,
  ExtensionSchemaCollisionError,
  ExtensionSchemaUnsupportedFieldError,
} from './extension.js';
export type { KafkaPluginExtension } from './extension.js';

export interface KafkaPluginOptions<TParsed = Record<string, unknown>> {
  basePath?: string;
  contextGraphId?: string;
  publishOptions?: Record<string, unknown>;
  extension?: KafkaPluginExtension<TParsed>;
}

const DEFAULT_BASE_PATH = '/api/kafka/streams';

/** What agents may call: the job of a registration belongs to its caller, and the reads ask for the caller's graph access. */
const routesUnder = (base: string): RoutePlugin['routes'] => [
  { methods: 'POST', path: `${base}/register`, access: 'owner' },
  { methods: 'GET', path: `${base}/register/:captureId`, access: 'token' },
  { methods: 'GET', path: base, access: 'graphRead' },
  { methods: 'GET', path: `${base}/*`, access: 'graphRead' },
];

export function createKafkaPlugin<TParsed = Record<string, unknown>>(
  opts: KafkaPluginOptions<TParsed> = {},
): RoutePlugin {
  if (opts.extension) {
    validateExtensionAgainstCore(opts.extension, coreSchema);
  }
  const basePath = opts.basePath ?? DEFAULT_BASE_PATH;
  const handle = createHandler({
    basePath,
    contextGraphId: opts.contextGraphId,
    publishOptions: opts.publishOptions,
    extension: opts.extension as KafkaPluginExtension<Record<string, unknown>> | undefined,
  });
  return { name: 'kafka-plugin', routes: routesUnder(basePath.replace(/\/$/, '')), handle };
}

const defaultPlugin: RoutePlugin = createKafkaPlugin();
export default defaultPlugin;
