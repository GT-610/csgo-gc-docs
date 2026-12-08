// A reference state machine for MM/1, driven by statemachine.json.
//
// This is not an implementation of a coordinator or an agent. It is the
// normative transition table made executable, so that an implementer can ask
// "what should happen if I am in state S and receive message M?" and get the
// same answer the spec gives, without reading prose.
//
// Run: node sm.mjs <role> <state> <event>
//   e.g. node sm.mjs agent Committing proposal

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sm = JSON.parse(readFileSync(join(here, "statemachine.json"), "utf8"));

/**
 * Look up what should happen.
 * Returns {action, to?, reason?, emits?, req} or null when the pair is not in
 * the table (which is itself a spec gap, not a licence to invent behaviour).
 */
export function step(role, state, event) {
  const table = sm.transitions[role];
  if (!table) throw new Error(`unknown role ${role}`);
  const hit = table.find((t) => t.state === state && t.on === event);
  if (hit) return hit;
  // Coordinator match splits its table: server-event reactions live in
  // `coordinator_match`, internal advances (proposal_sent, all_accepted, expired…)
  // live in `coordinator_match_advance`. Both are part of the same state machine.
  if (role === "coordinator_match") {
    const adv = sm.transitions.coordinator_match_advance ?? [];
    return adv.find((t) => t.state === state && t.on === event) ?? null;
  }
  return null;
}

/** All events the table knows for a role. */
export function events(role) {
  const own = sm.transitions[role].map((t) => t.on);
  const adv = role === "coordinator_match" ? (sm.transitions.coordinator_match_advance ?? []).map((t) => t.on) : [];
  return [...new Set([...own, ...adv])];
}

/** All states declared for a role. */
export function states(role) {
  return sm.roles[role].states;
}

/** Does this role have any terminal states? */
export function terminals(role) {
  return sm.roles[role].terminals ?? [];
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && process.argv[1].endsWith("sm.mjs")) {
  const [, , role, state, event] = process.argv;
  if (!role) {
    console.log("roles:", Object.keys(sm.roles).join(", "));
    process.exit(0);
  }
  if (!sm.roles[role]) {
    console.error(`unknown role: ${role}`);
    process.exit(2);
  }
  if (!state) {
    console.log(`states (${role}):`, states(role).join(", "));
    console.log(`events (${role}):`, events(role).sort().join(", "));
    process.exit(0);
  }
  if (!event) {
    const rows = sm.transitions[role].filter((t) => t.state === state);
    console.log(`${role} in ${state}:`);
    for (const r of rows) {
      const tail = r.to ? ` -> ${r.to}` : "";
      const why = r.reason ? ` (${r.reason})` : "";
      console.log(`  on ${r.on.padEnd(24)} ${r.action}${tail}${why}   [${r.req}]`);
    }
    process.exit(0);
  }
  const t = step(role, state, event);
  if (!t) {
    console.error(`no transition for ${role} ${state} on ${event}`);
    process.exit(1);
  }
  console.log(JSON.stringify(t, null, 2));
}
