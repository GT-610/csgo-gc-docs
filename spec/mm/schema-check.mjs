// Checks schema.json against registry.json and messages.md.
// Run: node schema-check.mjs
//
// schema.json is the machine-readable form of messages.md. If the two drift,
// third-party implementations will validate against a different field set than
// the prose describes — exactly the failure the spec exists to prevent.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, "schema.json"), "utf8"));
const registry = JSON.parse(readFileSync(join(here, "registry.json"), "utf8"));
const messagesMd = readFileSync(join(here, "messages.md"), "utf8");

const errors = [];
const warnings = [];
const fail = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

// ---------------------------------------------------------------- registry coverage
const schemaTypes = Object.keys(schema.messages);
const registryTypes = registry.messages.map((m) => m.type);

for (const t of registryTypes) {
  if (!schema.messages[t]) fail(`registry message ${t} has no schema entry`);
}
for (const t of schemaTypes) {
  if (!registryTypes.includes(t)) fail(`schema defines ${t} which is not in registry.json`);
}

// Direction must agree.
for (const m of registry.messages) {
  const s = schema.messages[m.type];
  if (!s) continue;
  if (s.direction !== m.direction) {
    fail(`${m.type}: registry direction=${m.direction} but schema direction=${s.direction}`);
  }
}

// ---------------------------------------------------------------- $ref integrity
const defs = Object.keys(schema.$defs ?? {});
const refs = new Set();
const walk = (node) => {
  if (!node || typeof node !== "object") return;
  if (typeof node.$ref === "string") refs.add(node.$ref);
  for (const v of Object.values(node)) walk(v);
};
walk(schema.messages);
for (const r of refs) {
  if (!r.startsWith("#/$defs/")) { fail(`unexpected $ref target: ${r}`); continue; }
  const name = r.slice("#/$defs/".length);
  if (!defs.includes(name)) fail(`dangling $ref: ${r}`);
}

// ---------------------------------------------------------------- prose agreement
// Every field declared required in the schema must be named in messages.md near
// its message heading, and every field in messages.md required column must be
// required here. This catches the common drift where prose gains a field that
// the schema never learns about.
// Find the "### N.M `type`" heading rather than the first mention anywhere in
// the file: the prose names messages before their own section.
function messageSection(type) {
  const lines = messagesMd.split("\n");
  const needle = "`" + type + "`";
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("### ")) continue;
    // A heading may name several messages (e.g. session.close / ping / alive);
    // accept it when the exact backticked token appears.
    if (line.includes(needle)) { start = i; break; }
  }
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("### ")) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}

for (const [type, s] of Object.entries(schema.messages)) {
  const section = messageSection(type);
  if (!section) { warn(`${type}: no messages.md section found for cross-check`); continue; }

  for (const field of s.required ?? []) {
    if (!section.includes("`" + field + "`")) {
      fail(`${type}: schema requires "${field}" but messages.md never names it`);
    }
  }
  // Every declared field must be named in the prose — including nested ones.
  // Walking only the top level let `identity.steamid64` drift out of the field
  // table unnoticed, which is exactly the drift this check exists to stop.
  // A nested field counts as documented when either its bare name or a dotted
  // path ending in it (`constraints.party_symmetry`) appears in the section.
  const declared = new Set();
  const collectFields = (node, prefix = "", depth = 0) => {
    if (!node || typeof node !== "object" || depth > 6) return;
    for (const [k, sub] of Object.entries(node.properties ?? {})) {
      declared.add(prefix ? `${prefix}.${k}` : k);
      collectFields(sub, prefix ? `${prefix}.${k}` : k, depth + 1);
    }
    if (node.items) collectFields(node.items, prefix, depth + 1);
  };
  collectFields({ properties: s.properties });
  for (const field of declared) {
    const leaf = field.split(".").at(-1);
    if (section.includes("`" + field + "`")) continue;
    if (section.includes("`" + leaf + "`")) continue;
    // A dotted mention anywhere in the section counts too, e.g. `{queued_parties: int}`.
    if (new RegExp("`[^`]*\\b" + leaf + "\\b[^`]*`").test(section)) continue;
    fail(`${type}: schema declares "${field}" but messages.md never names it (including nested fields)`);
  }
}

// ---------------------------------------------------------------- enums
// Schema enums for enum-ish fields must match the registry enums where one
// exists, otherwise a value could be legal in one document and illegal in the
// other.
const enumBindings = [
  ["proposal.reject", "reason", "reject_reasons"],
  ["match.abort", "reason", "abort_reasons"],
  ["match.ended", "reason", "match_end_reasons"],
  ["server.release", "reason", "release_reasons"],
  ["queue.leave", "reason", "leave_reasons"],
  ["queue.state", "state", "entry_states"],
  ["server.reserve_ack", "reason", "reserve_nack_reasons"],
  ["lease.release", "reason", "lease_release_reasons"],
  ["server.heartbeat", "state", "heartbeat_states"],
];
for (const [type, field, key] of enumBindings) {
  const s = schema.messages[type];
  if (!s?.properties?.[field]?.enum) { fail(`${type}.${field}: missing enum in schema`); continue; }
  const schemaVals = new Set(s.properties[field].enum);
  const regVals = new Set(registry[key] ?? []);
  for (const v of schemaVals) {
    if (!regVals.has(v)) fail(`${type}.${field}: "${v}" not in registry.${key}`);
  }
  for (const v of regVals) {
    if (!schemaVals.has(v)) fail(`${type}.${field}: registry.${key} has "${v}" missing from schema`);
  }
}

// Openness is part of the contract, not an implementation detail (MM-VER-009).
// A `reason` field is what a peer writes when it has something to say, so new
// values appear there over time: every reason enum must degrade unknown values
// instead of rejecting the message. A `state` field is what a receiver must act
// on, so an unknown state has to be an error rather than a guess — those stay
// closed. Nothing used to check this, so tolerance could be added or dropped
// silently and the two directions drifted apart.
for (const [type, field, key] of enumBindings) {
  const prop = schema.messages[type].properties[field];
  if (field === "reason") {
    if (prop.tolerateUnknown !== true) {
      fail(`${type}.reason: reason enums must be open (tolerateUnknown) or a new reason breaks old peers (MM-VER-009)`);
      continue;
    }
    if (typeof prop.unknownFallback !== "string") {
      fail(`${type}.reason: silent degradation needs an unknownFallback (MM-VER-009)`);
    } else if (!(registry[key] ?? []).includes(prop.unknownFallback)) {
      fail(`${type}.reason: unknownFallback "${prop.unknownFallback}" is not a registered ${key} value`);
    }
  } else if (prop.tolerateUnknown === true) {
    fail(`${type}.${field}: state enums must stay closed; an unknown state cannot be acted on (MM-VER-009)`);
  }
}

// slot_groups[].state is a strict subset: `unreachable` describes the whole
// session, never one group (MM-VER-008 forbids extending the group enum).
{
  const groupState = schema.messages["server.heartbeat"].properties.slot_groups.items.properties.state;
  const regVals = new Set(registry.slot_group_states ?? []);
  for (const v of groupState.enum) {
    if (!regVals.has(v)) fail(`server.heartbeat.slot_groups[].state: "${v}" not in registry.slot_group_states`);
  }
  for (const v of regVals) {
    if (!groupState.enum.includes(v)) fail(`server.heartbeat.slot_groups[].state: missing "${v}"`);
  }
  if (groupState.enum.includes("unreachable")) {
    fail("server.heartbeat.slot_groups[].state: unreachable is a session state, not a group state");
  }
}

// ---------------------------------------------------------------- numeric bounds
// The timing bounds in the schema must agree with registry defaults, or an
// implementation could accept a request the prose says is out of range.
const reserve = schema.messages["server.reserve"].properties.expires_in_ms;
if (reserve.minimum !== registry.defaults.reserve_ttl_min_ms) {
  fail(`server.reserve.expires_in_ms min ${reserve.minimum} != reserve_ttl_min_ms ${registry.defaults.reserve_ttl_min_ms}`);
}
if (reserve.maximum !== registry.defaults.reserve_ttl_max_ms) {
  fail(`server.reserve.expires_in_ms max ${reserve.maximum} != reserve_ttl_max_ms ${registry.defaults.reserve_ttl_max_ms}`);
}

const prop = schema.messages.proposal.properties.expires_in_ms;
if (prop.minimum !== registry.defaults.proposal_ttl_min_ms) {
  fail(`proposal.expires_in_ms min ${prop.minimum} != proposal_ttl_min_ms ${registry.defaults.proposal_ttl_min_ms}`);
}
if (prop.maximum !== registry.defaults.proposal_ttl_max_ms) {
  fail(`proposal.expires_in_ms max ${prop.maximum} != proposal_ttl_max_ms ${registry.defaults.proposal_ttl_max_ms}`);
}

const commit = schema.messages["match.commit"];
// MM-MSG-043 requires expires_in_ms >= join_deadline_ms + 60000. Since
// join_deadline_ms is itself a field, the schema can only enforce the floor
// implied by its own minimum; the runtime rule stays a `rules` entry.
const jdMin = commit.properties.join_deadline_ms.minimum;
if (commit.properties.expires_in_ms.minimum < jdMin + 60000) {
  fail(`match.commit.expires_in_ms minimum ${commit.properties.expires_in_ms.minimum} does not enforce join_deadline_ms(${jdMin}) + 60000 (MM-MSG-043)`);
}
if (!(commit.rules ?? []).some((r) => r.includes("MM-MSG-043"))) {
  fail("match.commit: MM-MSG-043 must remain a documented runtime rule");
}
if (commit.properties.join_deadline_ms.maximum !== 300000) {
  warn("match.commit.join_deadline_ms maximum is not the documented 300000 cap");
}


// ---------------------------------------------------------------- constraints
// Every declared cross-field constraint must cite a requirement that exists,
// and that requirement must be mentioned in messages.md. Otherwise the
// machine-readable rule floats free of the prose that justifies it.
const known = new Set([
  "array_length_equals", "gte_field_plus", "required_when", "forbidden_when",
  "not_both_true", "map_pool_required_when", "roster_parties_match", "roster_team_order",
]);
for (const [type, s] of Object.entries(schema.messages)) {
  for (const c of s.constraints ?? []) {
    if (!known.has(c.kind)) fail(`${type}: unknown constraint kind ${c.kind}`);
    if (!c.req) { fail(`${type}: constraint ${c.kind} cites no requirement`); continue; }
    if (!messagesMd.includes(c.req)) fail(`${type}: constraint ${c.kind} cites ${c.req} which messages.md never mentions`);
  }
}

// ---------------------------------------------------------------- tolerance metadata
// `tolerateUnknown` tells receivers to degrade an unknown enum value instead of
// rejecting it. Without `unknownFallback` that degradation would write
// `undefined` into the payload, so the two must always travel together.
{
  const walk = (node, path) => {
    if (!node || typeof node !== "object") return;
    if (node.tolerateUnknown && typeof node.unknownFallback !== "string") {
      fail(`${path}: tolerateUnknown requires a string unknownFallback`);
    }
    for (const [k, v] of Object.entries(node.properties ?? {})) walk(v, `${path}.${k}`);
    if (node.items) walk(node.items, `${path}[]`);
  };
  for (const [type, s] of Object.entries(schema.messages)) walk(s, type);
}

// ---------------------------------------------------------------- vector coverage
// Every registered message type needs at least one executable vector, otherwise
// the type is specified but never exercised.
const vectorsSrc = readFileSync(join(here, "vectors.mjs"), "utf8");
const exercised = new Set([...vectorsSrc.matchAll(/type:\s*"([a-z_.]+)"/g)].map((m) => m[1]));
for (const m of registry.messages) {
  if (!exercised.has(m.type)) fail(`message ${m.type} has no test vector in vectors.mjs`);
}
// ---------------------------------------------------------------- report
console.log(`schemas:  ${schemaTypes.length}`);
console.log(`defs:     ${defs.length}`);
console.log(`refs:     ${refs.size}`);
console.log("");

if (warnings.length) {
  console.log(`WARNINGS (${warnings.length}):`);
  for (const w of warnings) console.log("  ~ " + w);
  console.log("");
}
if (errors.length) {
  console.log(`ERRORS (${errors.length}):`);
  for (const e of errors) console.log("  ! " + e);
  process.exit(1);
}
console.log("OK: schema.json agrees with registry.json and messages.md.");
