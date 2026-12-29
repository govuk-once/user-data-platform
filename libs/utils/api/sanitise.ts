/** Storage keys that must never reach a consumer. */
export const INTERNAL_KEYS = [
  'ttl',
  'pk',
  'sk',
  'udpId',
  'lsi',
  'lsi_1',
  '__dataKey',
  'schemaEvaluationRequired',
  'schemaVersion',
];

export type SanitiseOptions = {
  /** Defaults to INTERNAL_KEYS. */
  omitKeys?: string[];
  /** Strip nested objects too. Defaults to false: top level (or each array item) only. */
  deep?: boolean;
};

const sanitiseValue = (value: unknown, omitKeys: Set<string>, deep: boolean): unknown => {
  if (Array.isArray(value)) {
    return value.map((v) => sanitiseValue(v, omitKeys, deep));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !omitKeys.has(key))
        .map(([key, val]) => [key, deep ? sanitiseValue(val, omitKeys, deep) : val]),
    );
  }

  return value;
};

/**
 * Removes internal keys from a response body. A JSON string body is parsed,
 * sanitised and serialised again.
 */
export function sanitiseBody(body: unknown, options: SanitiseOptions = {}): unknown {
  const omitKeys = new Set(options.omitKeys ?? INTERNAL_KEYS);
  const deep = options.deep ?? false;

  if (typeof body === 'string') {
    return JSON.stringify(sanitiseValue(JSON.parse(body), omitKeys, deep));
  }
  return sanitiseValue(body, omitKeys, deep);
}
