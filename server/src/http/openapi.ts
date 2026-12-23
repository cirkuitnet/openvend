import { jsonSchemaTransformObject } from 'fastify-type-provider-zod';

type TransformObject = typeof jsonSchemaTransformObject;

/**
 * Named components for schemas with an id (`.meta({ id })`). The library emits each one twice,
 * as `Item` for responses and `ItemInput` for requests, used or not. Drop what no route refers
 * to, and fold `XInput` into `X` unless both are used and really differ, so generated clients
 * get one class per thing. Drop `additionalProperties: false` too: a phone app that is older
 * than its server has to accept fields it doesn't know yet.
 */
export const openApiTransformObject: TransformObject = (input) => {
  const doc = jsonSchemaTransformObject(input) as ReturnType<TransformObject> & {
    components?: { schemas?: Record<string, unknown> };
    paths?: unknown;
  };
  const schemas = doc.components?.schemas;
  if (!schemas) return doc;

  const used = new Set<string>();
  const visit = (node: unknown): void => {
    for (const [, name] of JSON.stringify(node ?? null).matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
      if (!name || used.has(name)) continue;
      used.add(name);
      visit(schemas[name]);
    }
  };
  visit(doc.paths);

  const rename = new Map<string, string>();
  for (const name of used) {
    const base = name.endsWith('Input') ? name.slice(0, -'Input'.length) : null;
    if (!base || !(base in schemas)) continue;
    if (!used.has(base) || JSON.stringify(schemas[base]) === JSON.stringify(schemas[name])) rename.set(name, base);
  }
  const kept = Object.entries(schemas).filter(([name]) => used.has(name));
  const renamed = Object.fromEntries(kept.map(([name, schema]) => [rename.get(name) ?? name, schema]));
  return JSON.parse(
    JSON.stringify({ ...doc, components: { ...doc.components, schemas: renamed } }).replace(
      /"#\/components\/schemas\/([^"]+)"/g,
      (_, name: string) => `"#/components/schemas/${rename.get(name) ?? name}"`,
    ),
    (key, value: unknown) => (key === 'additionalProperties' && value === false ? undefined : value),
  ) as ReturnType<TransformObject>;
};
