// Vendored verbatim from discord-servers @ 6fb48947: src/services/ai/lead-filter-schema.js (see UPSTREAM.md).
/**
 * THE lead filter's output_schema (contract v2 with the Truck, 2026-11-19), pure: no I/O, no imports. Used by the
 * filter's reader (lead-filter-service.js), the reply parser (opportunity-ai-service.js) and Jala Health.
 */

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const typeMatches = (type, value) => {
  switch (type) {
    case "null":
      return value === null;
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    default:
      return false;
  }
};

/**
 * Validate a value against the JSON Schema subset the filter uses (type incl. type lists, enum, anyOf, required,
 * properties, additionalProperties: false). Returns the list of problems (empty = valid).
 */
export function validateAgainstSchema(value, schema, path = "$") {
  const problems = [];
  if (!isPlainObject(schema)) return problems;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    if (!schema.anyOf.some((branch) => validateAgainstSchema(value, branch, path).length === 0)) {
      problems.push(`${path}: anyOf`);
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(type, value))) problems.push(`${path}: type`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => option === value)) problems.push(`${path}: enum`);
  if (isPlainObject(value) && (schema.properties || schema.required || schema.additionalProperties === false)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, key)) problems.push(`${path}.${key}: required`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key))
        problems.push(...validateAgainstSchema(child, properties[key], `${path}.${key}`));
      else if (schema.additionalProperties === false) problems.push(`${path}.${key}: not allowed`);
    }
  }
  return problems;
}

// ── output_schema: strict-compatible, and contract v2 ─────────────────────────────────────────────────────────────
//
// The schema is SENT with every call (response_format json_schema, strict). The gateway (claude-servers) passes it to
// the codex CLI as `--output-schema`, which asks the model for a STRICT structured output: a schema outside the
// strict subset is refused upstream, and the gateway then answers every call with a fake "503 ALL_ACCOUNTS_EXHAUSTED"
// after trying each account (the Truck owner's office-gateway history, 2026-11-19). strictSchemaProblems() checks the
// subset BEFORE a call is ever made (a broken edit = "filter_invalid", never a call storm). The rules below are the
// published structured-output subset as of 2026-11; "type": [T, "null"] with an enum that lists null (the v2 `tier`)
// is inside it on paper and is confirmed only by the staging real call (BUILD.md, "staging real-call check").

const STRICT_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "description",
  "title",
  "$defs",
  "definitions",
  "$ref",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
]);
const STRICT_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
export const STRICT_SCHEMA_MAX_DEPTH = 5;
export const STRICT_SCHEMA_MAX_PROPERTIES = 100;

/**
 * Problems that would make the gateway's strict structured output refuse the schema ([] = accepted): the root is one
 * object (no anyOf); every object has additionalProperties false and lists EVERY property in required; only the
 * strict keywords (no minLength / maxLength / default / allOf / not / if ...); a type is one JSON type, or one type +
 * "null"; every enum value matches the declared type(s) (null only when "null" is one); an array has items; at most 5
 * levels and 100 properties.
 */
export function strictSchemaProblems(schema) {
  const problems = [];
  let propertyCount = 0;
  const visit = (node, path, depth, isRoot) => {
    if (!isPlainObject(node)) {
      problems.push(`${path}: not a schema object`);
      return;
    }
    for (const key of Object.keys(node)) {
      if (!STRICT_KEYWORDS.has(key)) problems.push(`${path}: "${key}" is not allowed in a strict schema`);
    }
    if (isRoot && (node.type !== "object" || node.anyOf !== undefined)) {
      problems.push(`${path}: the root must be one object (type "object", no anyOf)`);
    }
    const types = node.type === undefined ? [] : Array.isArray(node.type) ? node.type : [node.type];
    if (node.type !== undefined) {
      if (types.length === 0 || types.some((type) => !STRICT_TYPES.has(type))) problems.push(`${path}: unknown type`);
      if (new Set(types).size !== types.length) problems.push(`${path}: a type is listed twice`);
      if (types.filter((type) => type !== "null").length > 1) problems.push(`${path}: more than one non-null type`);
    } else if (node.anyOf === undefined && node.$ref === undefined) {
      problems.push(`${path}: no type`);
    }
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0) problems.push(`${path}: enum must be a non-empty list`);
      else if (types.length) {
        for (const option of node.enum) {
          if (!types.some((type) => typeMatches(type, option))) {
            problems.push(`${path}: enum value ${JSON.stringify(option)} does not match the type`);
          }
        }
      }
    }
    if (types.includes("object") || node.properties !== undefined) {
      if (depth > STRICT_SCHEMA_MAX_DEPTH) problems.push(`${path}: nested deeper than ${STRICT_SCHEMA_MAX_DEPTH}`);
      if (node.additionalProperties !== false) problems.push(`${path}: additionalProperties must be false`);
      const properties = isPlainObject(node.properties) ? node.properties : {};
      const required = Array.isArray(node.required) ? node.required : [];
      for (const key of Object.keys(properties)) {
        if (!required.includes(key)) problems.push(`${path}.${key}: must be listed in required`);
      }
      for (const key of required) {
        if (!Object.hasOwn(properties, key)) problems.push(`${path}: required "${key}" has no property`);
      }
      for (const [key, child] of Object.entries(properties)) {
        propertyCount++;
        visit(child, `${path}.${key}`, depth + 1, false);
      }
    }
    if (types.includes("array")) {
      if (isPlainObject(node.items)) visit(node.items, `${path}[]`, depth + 1, false);
      else problems.push(`${path}: an array needs items`);
    }
    if (node.anyOf !== undefined) {
      if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) problems.push(`${path}: anyOf must be a list`);
      else {
        node.anyOf.forEach((branch, i) => {
          visit(branch, `${path}.anyOf[${i}]`, depth + 1, false);
        });
      }
    }
    for (const defs of [node.$defs, node.definitions]) {
      if (isPlainObject(defs)) {
        for (const [key, child] of Object.entries(defs)) visit(child, `${path}.$defs.${key}`, depth + 1, false);
      }
    }
  };
  visit(schema, "$", 1, true);
  if (propertyCount > STRICT_SCHEMA_MAX_PROPERTIES) {
    problems.push(`$: more than ${STRICT_SCHEMA_MAX_PROPERTIES} properties`);
  }
  return problems;
}

/**
 * Contract v2 (the Truck owner's output_schema.v2.json, 2026-11-19): the reply's 10 keys, each required. The catcher
 * reads verdict / tier / reason / rev_share / non_dev / low_confidence, and writes rate / engine / work_summary /
 * nsfw into caught_opportunities (rate / engine / work_summary / is_nsfw). Each key: values its schema must accept
 * and one it must refuse.
 */
const CONTRACT_V2_KEYS = Object.freeze({
  verdict: { accepts: ["approved", "rejected"], refuses: 1 },
  tier: { accepts: [1, 2, 3, 4, null], refuses: "1" },
  reason: { accepts: ["x"], refuses: null },
  rev_share: { accepts: [true, false], refuses: "true" },
  non_dev: { accepts: [true, false], refuses: "true" },
  low_confidence: { accepts: [true, false], refuses: "true" },
  rate: { accepts: ["Unknown", "$500"], refuses: null },
  engine: { accepts: ["Unknown", "Unity"], refuses: null },
  work_summary: { accepts: ["x"], refuses: null },
  nsfw: { accepts: [true, false], refuses: "true" },
});
export const LEAD_FILTER_CONTRACT_KEYS = Object.freeze(Object.keys(CONTRACT_V2_KEYS));

/** Problems that make output_schema not contract v2 ([] = it is). */
export function contractSchemaProblems(schema) {
  if (!isPlainObject(schema)) return ["$: not a schema object"];
  const problems = [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const missing = LEAD_FILTER_CONTRACT_KEYS.filter((key) => !required.includes(key) || !Object.hasOwn(properties, key));
  if (missing.length) problems.push(`not contract v2: missing ${missing.join(", ")}`);
  for (const [key, { accepts, refuses }] of Object.entries(CONTRACT_V2_KEYS)) {
    if (!Object.hasOwn(properties, key)) continue;
    if (accepts.some((value) => validateAgainstSchema(value, properties[key]).length > 0)) {
      problems.push(`$.${key}: does not accept the contract's values`);
    } else if (validateAgainstSchema(refuses, properties[key]).length === 0) {
      problems.push(`$.${key}: accepts a value of the wrong type`);
    }
  }
  return problems;
}

/** Everything wrong with a stored output_schema ([] = usable): strict-compatible AND contract v2. */
export const leadFilterSchemaProblems = (schema) => [
  ...strictSchemaProblems(schema),
  ...contractSchemaProblems(schema),
];
