// A minimal, dependency-free validator for the MM/1 schema subset.
//
// This is not a general-purpose JSON Schema implementation. It supports exactly
// the keywords schema.json uses, so that third parties can copy this file and
// get the same pass/fail results without pulling in a validator library. That
// property matters: if conformance depends on which library you installed, it
// is not conformance.
//
// Supported: type, required, properties, enum, const, minimum, maximum,
// minLength, maxLength, pattern, items, minItems, maxItems, uniqueItems,
// additionalProperties, default, $ref (local #/$defs/...), rules (metadata).
//
// Run: node validate.mjs

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, "schema.json"), "utf8"));

const TYPE_CHECKS = {
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  string: (v) => typeof v === "string",
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
  null: (v) => v === null,
};

function resolveRef(ref) {
  if (!ref.startsWith("#/$defs/")) throw new Error(`unsupported $ref: ${ref}`);
  const name = ref.slice("#/$defs/".length);
  const def = schema.$defs?.[name];
  if (!def) throw new Error(`dangling $ref: ${ref}`);
  return def;
}

/**
 * Validate `value` against `node`. Returns an array of {path, message}.
 * Unknown keywords are ignored; unknown properties are allowed unless the
 * schema says otherwise (MM-MSG-002 requires tolerating unknown fields).
 */
export function validateNode(value, node, path = "") {
  const errs = [];
  const at = (p) => (p ? p : "<root>");

  if (node.$ref) {
    return validateNode(value, resolveRef(node.$ref), path);
  }

  if (node.type) {
    const check = TYPE_CHECKS[node.type];
    if (!check) {
      errs.push({ path: at(path), message: `unknown schema type ${node.type}` });
    } else if (!check(value)) {
      // MM-MSG-041: a field marked dropIfWrongType is dropped by the receiver and
      // the message still stands. It is a degradation, not a rejection (INV-9).
      if (!node.dropIfWrongType) {
        errs.push({ path: at(path), message: `expected ${node.type}` });
      }
      return errs; // further checks would be noise
    }
  }

  if (node.const !== undefined && value !== node.const) {
    errs.push({ path: at(path), message: `must equal ${JSON.stringify(node.const)}` });
  }

  if (node.enum && !node.enum.includes(value)) {
    // MM-MSG-036 / MM-MSG-045: these enums are forward-compatible. An unknown
    // value is degraded to the documented fallback by the receiver, never a
    // payload rejection (MM-PROP-024, MM-COMMIT-007, INV-9).
    if (!node.tolerateUnknown) {
      errs.push({ path: at(path), message: `must be one of ${node.enum.join(", ")}` });
    }
  }

  if (typeof value === "number") {
    if (node.minimum !== undefined && value < node.minimum) {
      errs.push({ path: at(path), message: `must be >= ${node.minimum}` });
    }
    if (node.maximum !== undefined && value > node.maximum) {
      errs.push({ path: at(path), message: `must be <= ${node.maximum}` });
    }
  }

  if (typeof value === "string") {
    if (node.minLength !== undefined && value.length < node.minLength) {
      errs.push({ path: at(path), message: `must be at least ${node.minLength} chars` });
    }
    if (node.maxLength !== undefined && value.length > node.maxLength) {
      errs.push({ path: at(path), message: `must be at most ${node.maxLength} chars` });
    }
    if (node.pattern && !new RegExp(node.pattern).test(value)) {
      errs.push({ path: at(path), message: `must match ${node.pattern}` });
    }
  }

  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) {
      errs.push({ path: at(path), message: `must have at least ${node.minItems} items` });
    }
    if (node.maxItems !== undefined && value.length > node.maxItems) {
      errs.push({ path: at(path), message: `must have at most ${node.maxItems} items` });
    }
    if (node.uniqueItems) {
      const seen = new Set();
      for (const [i, v] of value.entries()) {
        const key = JSON.stringify(v);
        if (seen.has(key)) errs.push({ path: `${at(path)}[${i}]`, message: "duplicate item" });
        seen.add(key);
      }
    }
    if (node.items) {
      value.forEach((v, i) => {
        errs.push(...validateNode(v, node.items, `${path}[${i}]`));
      });
    }
  }

  if (TYPE_CHECKS.object(value)) {
    for (const req of node.required ?? []) {
      if (!(req in value)) errs.push({ path: at(path), message: `missing required "${req}"` });
    }
    for (const [k, sub] of Object.entries(node.properties ?? {})) {
      if (!(k in value)) continue;
      // MM-MSG-004: an explicit null is equivalent to an absent optional field.
      if (value[k] === null && !(node.required ?? []).includes(k)) continue;
      errs.push(...validateNode(value[k], sub, path ? `${path}.${k}` : k));
    }
    if (node.additionalProperties && typeof node.additionalProperties === "object") {
      const known = new Set(Object.keys(node.properties ?? {}));
      for (const [k, v] of Object.entries(value)) {
        if (known.has(k)) continue;
        errs.push(...validateNode(v, node.additionalProperties, path ? `${path}.${k}` : k));
      }
    }
  }

  return errs;
}


// ---------------------------------------------------------------- constraints
// JSON Schema cannot express the cross-field rules the spec relies on. They are
// declared as machine-readable `constraints` on each message and enforced here,
// so third parties do not have to infer them from prose.

function checkConstraints(type, payload) {
  const msg = schema.messages[type];
  const errs = [];
  for (const c of msg?.constraints ?? []) {
    switch (c.kind) {
      case "array_length_equals": {
        const arr = payload[c.array];
        if (Array.isArray(arr) && payload[c.field] !== undefined && arr.length !== payload[c.field]) {
          errs.push({ path: c.array, message: `length must equal ${c.field} (${payload[c.field]})` });
        }
        break;
      }
      case "gte_field_plus": {
        const a = payload[c.field];
        const b = payload[c.other];
        if (typeof a === "number" && typeof b === "number" && a < b + c.plus) {
          errs.push({ path: c.field, message: `must be >= ${c.other} + ${c.plus}` });
        }
        break;
      }
      case "required_when": {
        const trigger = payload[c.when];
        const hit = Array.isArray(c.in) ? c.in.includes(trigger) : trigger === c.equals;
        // MM-WIRE-124: an explicit null is equivalent to an absent field.
        if (hit && payload[c.field] == null) {
          errs.push({ path: c.field, message: "required in this state" });
        }
        break;
      }
      case "forbidden_when": {
        const trigger = payload[c.when];
        const hit = Array.isArray(c.in) ? c.in.includes(trigger) : trigger === c.equals;
        // MM-WIRE-124: null counts as absent, so null is not a violation here.
        if (hit && payload[c.field] != null) {
          errs.push({ path: c.field, message: "must be absent in this state" });
        }
        break;
      }
      case "not_both_true": {
        if (c.fields.every((f) => payload[f] === true)) {
          errs.push({ path: c.fields.join("+"), message: "these flags contradict each other" });
        }
        break;
      }
      case "map_pool_required_when": {
        if (payload[c.field] === c.value && !Array.isArray(payload[c.requires])) {
          errs.push({ path: c.requires, message: `required when ${c.field} is ${c.value}` });
        }
        break;
      }
      case "roster_parties_match": {
        const roster = payload.roster ?? [];
        const parties = payload.parties ?? [];
        const byKey = new Map();
        for (const p of parties) byKey.set(p.party_key, p);
        const counts = new Map();
        for (const m of roster) counts.set(m.party_key, (counts.get(m.party_key) ?? 0) + 1);
        for (const [key, n] of counts) {
          const party = byKey.get(key);
          if (!party) errs.push({ path: "parties", message: `roster references unknown party ${key}` });
          else if (party.size !== n) errs.push({ path: "parties", message: `party ${key} size ${party.size} != ${n} in roster` });
        }
        for (const key of byKey.keys()) {
          if (!counts.has(key)) errs.push({ path: "roster", message: `party ${key} has no roster members` });
        }
        break;
      }
      case "roster_team_order": {
        const roster = payload.roster ?? [];
        let seenTeam1 = false;
        for (const m of roster) {
          if (m.team === 1) seenTeam1 = true;
          else if (seenTeam1 && m.team === 0) {
            errs.push({ path: "roster", message: "team 0 members must precede team 1" });
            break;
          }
        }
        break;
      }
      default:
        errs.push({ path: "<schema>", message: `unknown constraint kind ${c.kind}` });
    }
  }
  return errs;
}
/** Validate a payload for a given message type. */
export function validate(type, payload) {
  const msg = schema.messages[type];
  if (!msg) return [{ path: "<root>", message: `unknown message type ${type}` }];
  const structural = validateNode(payload, {
    type: "object",
    required: msg.required,
    properties: msg.properties,
  });
  return structural.concat(checkConstraints(type, payload));
}

/**
 * Apply the documented receiver-side degradations to a payload (INV-9).
 *
 * Validation alone tells a receiver "this is legal"; it does not tell it what to
 * DO with the forward-compatible values the spec requires it to tolerate. This
 * function is the normative answer, so third parties do not have to re-derive
 * it from prose:
 *   - MM-MSG-036: unknown proposal.reject.reason  -> "policy"
 *   - MM-MSG-045: unknown match.abort.reason      -> "cancelled"
 *   - MM-MSG-041: a non-object draft              -> dropped
 *   - MM-WIRE-124: null on an optional field      -> treated as absent
 * Returns a new payload; the input is not mutated.
 */
export function normalize(type, payload) {
  const msg = schema.messages[type];
  if (!msg) return payload;
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    const node = msg.properties?.[k];
    const required = (msg.required ?? []).includes(k);
    if (v === null && !required) continue; // MM-MSG-004 / MM-WIRE-124
    if (node) {
      if (node.dropIfWrongType && !TYPE_CHECKS[node.type]?.(v)) continue; // MM-MSG-041
      if (node.enum && node.tolerateUnknown && !node.enum.includes(v)) {
        out[k] = node.unknownFallback; // MM-MSG-036 / MM-MSG-045
        continue;
      }
    }
    out[k] = v;
  }
  return out;
}
