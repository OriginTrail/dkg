import { z, type ZodObject, type ZodRawShape } from 'zod';

export interface KafkaPluginExtension<TParsed> {
  schema: ZodObject<ZodRawShape>;
  augment: (parsed: TParsed) => Record<string, unknown>;
}

export class ExtensionSchemaCollisionError extends Error {
  readonly collidingKeys: string[];
  constructor(collidingKeys: string[]) {
    super(
      `kafka-plugin extension schema redeclares core key(s): ${collidingKeys.join(', ')}. ` +
        'Extensions must add only fields outside the core schema.',
    );
    this.name = 'ExtensionSchemaCollisionError';
    this.collidingKeys = collidingKeys;
  }
}

export class ExtensionSchemaUnsupportedFieldError extends Error {
  readonly unsupportedFields: string[];
  constructor(unsupportedFields: string[]) {
    super(
      `kafka-plugin extension schema contains non-scalar field(s): ${unsupportedFields.join(', ')}. ` +
        'Extensions must use scalar fields so discovery can round-trip them.',
    );
    this.name = 'ExtensionSchemaUnsupportedFieldError';
    this.unsupportedFields = unsupportedFields;
  }
}

export function validateExtensionAgainstCore<TParsed>(
  extension: KafkaPluginExtension<TParsed>,
  coreSchema: ZodObject<ZodRawShape>,
): void {
  const extShape = extension.schema.shape;
  if (!extShape || typeof extShape !== 'object') {
    throw new TypeError('kafka-plugin extension.schema must be a Zod object schema (has .shape)');
  }
  const catchall = extension.schema.def.catchall;
  if (catchall && !(catchall instanceof z.ZodNever)) {
    throw new ExtensionSchemaUnsupportedFieldError(['*']);
  }
  const coreKeys = new Set(Object.keys(coreSchema.shape));
  const colliding = Object.keys(extShape).filter((k) => coreKeys.has(k));
  if (colliding.length > 0) {
    throw new ExtensionSchemaCollisionError(colliding);
  }

  const unsupported = Object.entries(extShape)
    .filter(([, fieldSchema]) => !isSupportedScalarField(fieldSchema))
    .map(([field]) => field);
  if (unsupported.length > 0) {
    throw new ExtensionSchemaUnsupportedFieldError(unsupported);
  }
}

function isSupportedScalarField(schema: unknown): boolean {
  // Zod 4 keeps refinements on the scalar itself. Only unwrap wrappers that
  // preserve its output type. Nullable schemas and transforms stay unsupported.
  while (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodCatch
  ) {
    schema = schema.unwrap();
  }
  if (schema instanceof z.ZodLiteral) {
    return [...schema.values].every(isNonNullScalar);
  }
  return (
    schema instanceof z.ZodString ||
    schema instanceof z.ZodNumber ||
    schema instanceof z.ZodBoolean ||
    schema instanceof z.ZodEnum
  );
}

function isNonNullScalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}
