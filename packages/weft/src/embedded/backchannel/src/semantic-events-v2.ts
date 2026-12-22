/**
 * Revision 2 of the semantic event wire format, the dual reader for both revisions and the pure
 * rules a producer and receiver apply to them. Revision 1 is `semantic-events`, which this module
 * reads and never changes. It imports only that module and `zod`.
 *
 * @module semantic-events-v2
 */

import { z } from 'zod';

import { SemanticEventSchema, type SemanticEvent } from './semantic-events.ts';

// Revision 1's own field schemas, so the two revisions cannot disagree about a shared field.
const [modelEventSchema, toolEventSchema, approvalEventSchema, artifactEventSchema] =
  SemanticEventSchema.options;
const {
  version: _version,
  kind: _kind,
  observation: _observation,
  ...envelopeFields
} = modelEventSchema.shape;
const {
  provider: labelSchema,
  outcome: modelOutcomeSchema,
  inputTokens: optionalCountSchema,
} = modelEventSchema.shape.observation.shape;
const countSchema = optionalCountSchema.unwrap();

/** Wire revisions, carried in the `version` field that every event has had since revision 1. */
export const SEMANTIC_EVENT_REVISIONS = [1, 2] as const;

/** A wire revision this module reads. */
export type SemanticEventRevision = (typeof SEMANTIC_EVENT_REVISIONS)[number];

// The identifier format of the Worker contract (`worker-contracts`), repeated here because this
// leaf imports only `zod`. A test holds the two to the same answers.
const SECRET_SHAPED =
  /^(?:(?:sk|pk|rk)[-_]|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[abprs]-|glpat-|AKIA|ASIA|eyJ)|^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$|[A-Za-z0-9_-]{40,}/;
const identifierSchema = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .refine((value) => !SECRET_SHAPED.test(value));
const referenceSchema = z.strictObject({ scope: identifierSchema, id: identifierSchema });

const decimalSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,12})?$/);
const wholeQuantitySchema = z.string().regex(/^(?:0|[1-9][0-9]{0,14})$/);
const currencySchema = z.string().regex(/^[A-Z]{3}$/);

const tokenCountSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.enum(['provider-reported', 'estimated']), tokens: countSchema }),
  z.strictObject({ source: z.literal('unknown') }),
]);

const usageSchema = z
  .strictObject({
    inputTokens: tokenCountSchema,
    outputTokens: tokenCountSchema,
    cachedInputTokens: tokenCountSchema,
    reasoningTokens: tokenCountSchema,
  })
  .superRefine((usage, context) => {
    for (const [subset, total] of [
      ['cachedInputTokens', 'inputTokens'],
      ['reasoningTokens', 'outputTokens'],
    ] as const) {
      const part = usage[subset];
      const whole = usage[total];
      // An estimate is no ground for discarding the other count, so only two reports can conflict.
      if (part.source !== 'provider-reported' || whole.source !== 'provider-reported') continue;
      if (part.tokens > whole.tokens) {
        context.addIssue({
          code: 'custom',
          path: [subset],
          message: 'A subset exceeds its total.',
        });
      }
    }
  });

const chargeSchema = z.strictObject({
  basis: z.literal('authoritative'),
  amount: decimalSchema,
  currency: currencySchema,
});

const modeledRetailValueSchema = z.strictObject({
  basis: z.literal('modeled'),
  amount: decimalSchema,
  currency: currencySchema,
});

// The minutes of `minute`, `hour`, `day` and `week`. A month has no fixed length.
const NAMED_WINDOW_MINUTES: ReadonlySet<number> = new Set([1, 60, 1440, 10_080]);

/** A window by name, or in whole minutes when no name has that length: one form per duration. */
const quotaWindowSchema = z.union([
  z.enum(['minute', 'hour', 'day', 'week', 'month', 'billing-period', 'unspecified']),
  z.strictObject({
    minutes: z
      .int()
      .positive()
      .refine((minutes) => !NAMED_WINDOW_MINUTES.has(minutes)),
  }),
]);

const quotaFields = {
  window: quotaWindowSchema,
  observedAt: z.iso.datetime(),
  resetsAt: z.iso.datetime().optional(),
};

const percentSchema = z.string().regex(/^(?:100(?:\.0{1,12})?|[1-9]?[0-9](?:\.[0-9]{1,12})?)$/);

const quotaSchema = z.discriminatedUnion('unit', [
  z.strictObject({
    ...quotaFields,
    unit: z.enum(['requests', 'tokens']),
    remaining: wholeQuantitySchema,
    limit: wholeQuantitySchema.optional(),
  }),
  z.strictObject({
    ...quotaFields,
    unit: z.literal('credits'),
    remaining: decimalSchema,
    limit: decimalSchema.optional(),
  }),
  z.strictObject({
    ...quotaFields,
    unit: z.literal('currency'),
    currency: currencySchema,
    remaining: decimalSchema,
    limit: decimalSchema.optional(),
  }),
  // A share of a whole the provider does not size, so there is no limit to state.
  z.strictObject({ ...quotaFields, unit: z.literal('percent'), remaining: percentSchema }),
]);

const senderClaimSchema = z.strictObject({
  runtime: z.enum(['local', 'hosted', 'customer-managed']),
  enforcement: z
    .discriminatedUnion('boundary', [
      z.strictObject({ boundary: z.literal('none') }),
      z.strictObject({ boundary: z.literal('host') }),
      z.strictObject({ boundary: z.literal('gateway'), gateway: referenceSchema }),
    ])
    .optional(),
  worker: referenceSchema.optional(),
});

const evidenceSchema = z.strictObject({
  kind: z.enum([
    'provider-response',
    'provider-usage-report',
    'gateway-record',
    'host-meter',
    'price-catalog',
  ]),
  reference: referenceSchema,
});

// Funding (`billing`) and location (`senderClaim.runtime`) are independent on the wire. Which of
// them a connection may combine is the connection descriptor's rule.
const modelObservationV2Schema = z.strictObject({
  provider: labelSchema,
  model: labelSchema,
  outcome: modelOutcomeSchema,
  billing: z.enum(['api-key', 'plan', 'platform', 'none']),
  purpose: z.enum(['model-inference', 'agent-harness']),
  connection: referenceSchema.optional(),
  senderClaim: senderClaimSchema,
  usage: usageSchema,
  charge: chargeSchema.optional(),
  modeledRetailValue: modeledRetailValueSchema.optional(),
  quota: quotaSchema.optional(),
  evidence: z.array(evidenceSchema).min(1).max(8).optional(),
});

const eventFieldsV2 = { ...envelopeFields, version: z.literal(2) };

const eventV2Union = z.discriminatedUnion('kind', [
  z.strictObject({
    ...eventFieldsV2,
    kind: z.literal('model'),
    observation: modelObservationV2Schema,
  }),
  z.strictObject({
    ...eventFieldsV2,
    kind: z.literal('tool'),
    observation: toolEventSchema.shape.observation,
  }),
  z.strictObject({
    ...eventFieldsV2,
    kind: z.literal('approval'),
    observation: approvalEventSchema.shape.observation,
  }),
  z.strictObject({
    ...eventFieldsV2,
    kind: z.literal('artifact'),
    observation: artifactEventSchema.shape.observation,
  }),
]);

/** Stands in for a value that is not plain own data, so that no schema accepts it. */
const unreadable = Symbol('unreadable');

/** An empty copy to fill, or nothing for an array with a hole or an extra field. */
function emptyCopy(value: object): object | undefined {
  if (!Array.isArray(value)) return Object.create(null) as object;
  // A dense array's own keys are its indices and `length`.
  return Reflect.ownKeys(value).length === value.length + 1 ? [] : undefined;
}

/** A data property under a string key, or nothing. An accessor is never called. */
function dataProperty(value: object, key: string | symbol): { value: unknown } | undefined {
  if (typeof key !== 'string') return undefined;
  const property = Object.getOwnPropertyDescriptor(value, key)!;
  return Object.hasOwn(property, 'value') ? { value: property.value as unknown } : undefined;
}

/**
 * Copies a decoded JSON value, reading own data properties only, so nothing inherited is ever
 * read. An accessor, a symbol key, an array with a hole or an extra field, or nesting past any
 * event shape makes the containing value unreadable.
 */
function ownData(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== 'object') return value;
  const copy = depth > 8 ? undefined : emptyCopy(value);
  if (!copy) return unreadable;
  for (const key of Reflect.ownKeys(value)) {
    if (key === 'length' && Array.isArray(value)) continue;
    const property = dataProperty(value, key);
    if (!property) return unreadable;
    // Defining, not assigning, keeps a `__proto__` key an own key for the schema to refuse.
    Object.defineProperty(copy, key, {
      value: ownData(property.value, depth + 1),
      enumerable: true,
    });
  }
  return copy;
}

/**
 * Revision 2 of the metadata-only event contract. It adds funding, execution, usage, amount, quota
 * and evidence metadata to model events; tool, approval and artifact observations are those of
 * revision 1. It reads own data only and rejects unknown fields at every level. Every value is the
 * sender's statement: the schema has no field that says a receiver verified anything.
 */
export const SemanticEventV2Schema = z.preprocess((input) => ownData(input, 0), eventV2Union);

/** A validated revision 2 event. */
export type SemanticEventV2 = z.infer<typeof SemanticEventV2Schema>;

type ModelObservationV2 = Extract<SemanticEventV2, { kind: 'model' }>['observation'];

/** An opaque, host-issued reference in the Worker contract's identifier format. */
export type SemanticOpaqueReference = z.infer<typeof referenceSchema>;
/** A token count and where it came from. An unknown count has no number. */
export type SemanticTokenCount = ModelObservationV2['usage']['inputTokens'];
/** Token counts of one dispatch. Cached input and reasoning are parts of input and output. */
export type SemanticUsage = ModelObservationV2['usage'];
/** An amount a provider or platform actually charged. */
export type SemanticCharge = NonNullable<ModelObservationV2['charge']>;
/** What the usage would cost at modeled retail prices. It is not a charge. */
export type SemanticModeledRetailValue = NonNullable<ModelObservationV2['modeledRetailValue']>;
/** A quota measurement with its own unit, window and observation time. */
export type SemanticQuota = NonNullable<ModelObservationV2['quota']>;
/** Where the sender says the call ran and what it says enforced policy. Unverified. */
export type SemanticSenderClaim = ModelObservationV2['senderClaim'];

/** Why the dual reader refused an input. */
export type SemanticEventRefusal =
  | 'not-an-object'
  | 'missing-revision'
  | 'malformed-revision'
  | 'unsupported-revision'
  | 'invalid-event';

/** A dual read. A refusal carries codes and schema-defined paths, never an input key or value. */
export type SemanticEventReadResult =
  | { readonly ok: true; readonly revision: 1; readonly event: SemanticEvent }
  | { readonly ok: true; readonly revision: 2; readonly event: SemanticEventV2 }
  | {
      readonly ok: false;
      readonly code: SemanticEventRefusal;
      readonly issues: readonly {
        readonly code: string;
        readonly path: readonly PropertyKey[];
      }[];
    };

function refused(code: SemanticEventRefusal, error?: z.ZodError): SemanticEventReadResult {
  const issues = (error?.issues ?? []).map((issue) => ({ code: issue.code, path: issue.path }));
  return { ok: false, code, issues };
}

/** The event's own revision number, or why it has none. */
function readRevision(input: unknown): number | SemanticEventRefusal {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return 'not-an-object';
  const property = Object.getOwnPropertyDescriptor(input, 'version');
  if (!property) return 'missing-revision';
  const revision: unknown = property.value;
  return Number.isSafeInteger(revision) && (revision as number) >= 1
    ? (revision as number)
    : 'malformed-revision';
}

function readRevision1(input: unknown): SemanticEventReadResult {
  const parsed = SemanticEventSchema.safeParse(ownData(input, 0));
  return parsed.success
    ? { ok: true, revision: 1, event: parsed.data }
    : refused('invalid-event', parsed.error);
}

function readRevision2(input: unknown): SemanticEventReadResult {
  const parsed = SemanticEventV2Schema.safeParse(input);
  return parsed.success
    ? { ok: true, revision: 2, event: parsed.data }
    : refused('invalid-event', parsed.error);
}

/**
 * Reads a decoded JSON event of either revision. The revision is the event's own `version` number,
 * which every released revision 1 event carries, so the two are never told apart by shape. An
 * absent, non-integer or unknown revision is refused and is never read as revision 1.
 */
export function readSemanticEvent(input: unknown): SemanticEventReadResult {
  const revision = readRevision(input);
  if (typeof revision === 'string') return refused(revision);
  if (revision === 1) return readRevision1(input);
  return revision === 2 ? readRevision2(input) : refused('unsupported-revision');
}

/**
 * Chooses the revision a producer may send, from the list its receiver advertised over their
 * authenticated channel. Anything but a list is no advertisement, and such a receiver is a
 * revision 1 receiver, because those predate advertisement. A list gives 2 when it holds the number
 * 2, otherwise 1 when it holds the number 1. A list with neither, including an empty one or one of
 * strings, gives `undefined`: send nothing.
 */
export function selectSemanticEventRevision(
  advertised: unknown,
): SemanticEventRevision | undefined {
  if (!Array.isArray(advertised)) return 1;
  const listed = new Set<unknown>(Object.values(advertised));
  if (listed.has(2)) return 2;
  return listed.has(1) ? 1 : undefined;
}

/** Token counts a receiver may account as fact. An absent member is not zero; it is unknown. */
export interface SemanticAuthoritativeTokenUsage {
  /** Every input token of the dispatch, cached ones included. */
  readonly inputTokens?: number;
  /** Every output token of the dispatch, reasoning ones included. */
  readonly outputTokens?: number;
  /** Already counted in `inputTokens`. */
  readonly cachedInputTokens?: number;
  /** Already counted in `outputTokens`. */
  readonly reasoningTokens?: number;
  /** Input plus output, present only when both are. */
  readonly totalTokens?: number;
}

function reportedTokens(count: SemanticTokenCount): number | undefined {
  return count.source === 'provider-reported' ? count.tokens : undefined;
}

/**
 * The provider-reported counts of a committed model event. Committing an event does not promote an
 * estimated or unknown count, and a provisional event yields nothing.
 */
export function semanticAuthoritativeTokenUsage(
  event: SemanticEventV2,
): SemanticAuthoritativeTokenUsage {
  if (event.kind !== 'model' || event.phase !== 'committed') return {};
  const { usage } = event.observation;
  const inputTokens = reportedTokens(usage.inputTokens);
  const outputTokens = reportedTokens(usage.outputTokens);
  const cachedInputTokens = reportedTokens(usage.cachedInputTokens);
  const reasoningTokens = reportedTokens(usage.reasoningTokens);
  const total =
    inputTokens === undefined || outputTokens === undefined
      ? undefined
      : inputTokens + outputTokens;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(Number.isSafeInteger(total) ? { totalTokens: total as number } : {}),
  };
}

/** A receiver's own finding about a sender's gateway claim. It is never part of an event. */
export type SemanticGatewayVerification =
  | { readonly status: 'verified'; readonly gateway: SemanticOpaqueReference }
  | {
      readonly status: 'unverified';
      readonly reason:
        'no-gateway-claim' | 'producer-not-authenticated-as-gateway' | 'gateway-mismatch';
    };

/**
 * Checks a gateway claim against the identity the receiver authenticated for the producer.
 * `authenticatedGateway` comes from that authentication and never from the event, so a sender
 * cannot become trusted by naming a gateway.
 */
export function verifySemanticGatewayClaim(
  event: SemanticEventV2,
  authenticatedGateway: SemanticOpaqueReference | undefined,
): SemanticGatewayVerification {
  const enforcement =
    event.kind === 'model' ? event.observation.senderClaim.enforcement : undefined;
  if (enforcement?.boundary !== 'gateway') {
    return { status: 'unverified', reason: 'no-gateway-claim' };
  }
  if (!authenticatedGateway) {
    return { status: 'unverified', reason: 'producer-not-authenticated-as-gateway' };
  }
  const { scope, id } = enforcement.gateway;
  if (authenticatedGateway.scope !== scope || authenticatedGateway.id !== id) {
    return { status: 'unverified', reason: 'gateway-mismatch' };
  }
  return { status: 'verified', gateway: { scope, id } };
}
