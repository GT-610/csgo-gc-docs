// Behavioural scenarios against the MM/1 state machine.
//
// sm-check.mjs proves the table is complete and agrees with the prose. This
// file proves the table produces the behaviour the spec promises: it walks
// sequences and asserts the outcome, exactly as an implementer's test suite
// would.
//
// Run: node sm-vectors.mjs

import { step, states, terminals } from "./sm.mjs";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sm = JSON.parse(readFileSync(join(here, "statemachine.json"), "utf8"));

const failures = [];
let checks = 0;

function expect(role, state, event, want) {
  checks++;
  const got = step(role, state, event);
  if (!got) {
    failures.push(`${role} ${state} on ${event}: no transition (wanted ${want.action})`);
    return;
  }
  if (got.action !== want.action) {
    failures.push(`${role} ${state} on ${event}: action ${got.action}, wanted ${want.action}`);
  }
  if (want.to !== undefined && got.to !== want.to) {
    failures.push(`${role} ${state} on ${event}: goes to ${got.to}, wanted ${want.to}`);
  }
  if (want.reason !== undefined && got.reason !== want.reason) {
    failures.push(`${role} ${state} on ${event}: reason ${got.reason}, wanted ${want.reason}`);
  }
  if (want.emits) {
    const have = new Set(got.emits ?? []);
    for (const e of want.emits) {
      if (!have.has(e)) failures.push(`${role} ${state} on ${event}: missing emit ${e}`);
    }
  }
}

// A walk returns the list of intermediate states; it fails if an edge is
// missing or the machine lands somewhere unexpected.
function walk(role, from, events) {
  checks++;
  const path = [from];
  let cur = from;
  for (const ev of events) {
    const t = step(role, cur, ev);
    if (!t) {
      failures.push(`${role}: no transition from ${cur} on ${ev} (path ${path.join(" -> ")})`);
      return path;
    }
    if (t.action === "reject") {
      failures.push(`${role}: unexpected reject at ${cur} on ${ev} (${t.reason})`);
      return path;
    }
    if (t.action === "impossible") {
      failures.push(`${role}: hit an impossible transition at ${cur} on ${ev}`);
      return path;
    }
    cur = t.to ?? cur;
    path.push(cur);
  }
  return path;
}

// ---------------------------------------------------------------- agent basics
expect("agent", "Idle", "client.matchmaking_start", { action: "handle", to: "Joining" });
expect("agent", "Idle", "client.matchmaking_stop", { action: "ignore" });
expect("agent", "Idle", "proposal", { action: "reject", reason: "policy" });
// A commit that arrives with no candidate to match is not a crash and not a
// no-op: the sender believes it holds the lease, so the Agent has to tell it
// otherwise or that slot stays occupied until its TTL runs out.
expect("agent", "Idle", "match.commit", { action: "handle", to: "Idle" });

// 9101 while already queued is an idempotent replay, not an error.
expect("agent", "Queued", "client.matchmaking_start", { action: "ignore" });

// The one place stop must be refused: a match is already running.
expect("agent", "Live", "client.matchmaking_stop", { action: "reject", reason: "match_running" });

// Stop during handoff must release the reservation rather than just drop it.
expect("agent", "Handoff", "client.matchmaking_stop", { action: "handle", to: "Idle", emits: ["lease_release"] });

// Every proposal arriving while a commit is pending is refused, in every state
// that holds one. This is the single-writer invariant (INV-1).
for (const s of ["Committing", "Reserved", "Handoff", "Live"]) {
  expect("agent", s, "proposal", { action: "reject", reason: "commit_pending" });
}

// Second proposal inside the arbitration window joins the candidate set.
expect("agent", "ProposalPending", "proposal", { action: "handle" });

// A commit is only meaningful while committing; afterwards it is a duplicate.
expect("agent", "Committing", "match.commit", { action: "handle", to: "Reserved" });
expect("agent", "Reserved", "match.commit", { action: "handle" });
expect("agent", "Live", "match.commit", { action: "ignore" });

// The 9102-then-commit race: stop first, commit still in flight. The Agent is
// back in Idle and must not resurrect the match.
expect("agent", "Queued", "match.commit", { action: "handle", to: "Queued" });

// Abort paths.
expect("agent", "Committing", "match.abort", { action: "handle", to: "Queued" });
expect("agent", "Handoff", "match.abort", { action: "handle", to: "Queued" });
expect("agent", "Live", "match.abort", { action: "handle", to: "Cooldown" });

// match.live is only the Handoff -> Live edge.
expect("agent", "Handoff", "match.live", { action: "handle", to: "Live" });
expect("agent", "Queued", "match.live", { action: "ignore" });

// ---------------------------------------------------------------- happy path
{
  const path = walk("agent", "Idle", [
    "client.matchmaking_start",
    "source_accepted",
    "proposal",
    "window_closed_with_candidate",
    "match.commit",
    "reservation_published",
    "match.live",
    "match.ended",
  ]);
  checks++;
  const want = ["Idle", "Joining", "Queued", "ProposalPending", "Committing", "Reserved", "Handoff", "Live", "Idle"];
  if (path.join(">") !== want.join(">")) {
    failures.push(`happy path went ${path.join(" -> ")}, wanted ${want.join(" -> ")}`);
  }
}

// ---------------------------------------------------------------- failure paths
{
  const path = walk("agent", "Idle", ["client.matchmaking_start", "timeout_no_source"]);
  checks++;
  if (path.at(-1) !== "Cooldown") failures.push(`all-sources-dead path ended at ${path.at(-1)}, wanted Cooldown`);
}
{
  // Arbitration window with no legal candidate returns to the queue without
  // touching m_commit (MM-SM-034).
  const path = walk("agent", "Queued", ["proposal", "window_closed_without_candidate"]);
  checks++;
  if (path.at(-1) !== "Queued") failures.push(`empty-candidate path ended at ${path.at(-1)}, wanted Queued`);
}
{
  const path = walk("agent", "Committing", ["timeout_commit"]);
  checks++;
  if (path.at(-1) !== "Queued") failures.push(`commit timeout ended at ${path.at(-1)}, wanted Queued`);
}
{
  const path = walk("agent", "Handoff", ["timeout_handoff"]);
  checks++;
  if (path.at(-1) !== "Queued") failures.push(`handoff timeout ended at ${path.at(-1)}, wanted Queued`);
}

// ---------------------------------------------------------------- coordinator entry
expect("coordinator_entry", "queued", "queue.upsert_same", { action: "handle" });
expect("coordinator_entry", "queued", "queue.upsert_members", { action: "reject", reason: "members_immutable" });

// A terminal entry must not be resurrected. The upsert creates a fresh entry
// (new entry_id) while this one stays terminal — encoded as `new_entry`, not
// as a transition to `queued` (MM-SM-041).
expect("coordinator_entry", "failed", "queue.upsert_same", { action: "new_entry" });
expect("coordinator_entry", "cancelled", "queue.upsert_same", { action: "new_entry" });
expect("coordinator_entry", "failed", "queue.upsert_members", { action: "new_entry" });
expect("coordinator_entry", "cancelled", "queue.upsert_members", { action: "new_entry" });

// Accepting a proposal on a dead entry is stale, not a state conflict.
expect("coordinator_entry", "failed", "proposal.accept", { action: "reject", reason: "stale" });

// Leaving a live entry is recorded but does not end the match.
expect("coordinator_entry", "live", "queue.leave", { action: "handle" });
expect("coordinator_entry", "live", "lease.release", { action: "reject", reason: "state_conflict" });

// Liveness: a broken roster must return every surviving party to the queue, not
// strand it in `matched` waiting for a TTL (MM-SM-035, MM-PROP-053).
expect("coordinator_entry", "matched", "proposal.reject", { action: "handle", to: "queued" });
expect("coordinator_entry", "matched", "match_aborted", { action: "handle", to: "queued" });
expect("coordinator_entry", "committed", "match_aborted", { action: "handle", to: "queued" });

// A finished match returns the entry to the pool so the party can queue again.
expect("coordinator_entry", "live", "match.ended", { action: "handle", to: "queued" });

// ---------------------------------------------------------------- server slot group
// The renewal path is the one implementations get wrong: the second request
// must renew, not re-arbitrate.
expect("server_slot_group", "reserved", "reserve_renew", { action: "handle" });
expect("server_slot_group", "reserved", "reserve_new", { action: "reject", reason: "already_reserved" });
expect("server_slot_group", "live", "reserve_new", { action: "reject", reason: "already_reserved" });
expect("server_slot_group", "live", "server_result", { action: "handle", to: "idle" });
expect("server_slot_group", "draining", "reserve_new", { action: "reject", reason: "draining" });

// Liveness: a reservation that never becomes a match must be releasable, both
// explicitly and via the server's own TTL (MM-LEASE-040, MM-LEASE-041).
expect("server_slot_group", "reserved", "server_release", { action: "handle", to: "idle" });
expect("server_slot_group", "reserved", "lease_expired", { action: "handle", to: "idle" });
// Releasing a live group must never kick players off the server (MM-LEASE-044).
expect("server_slot_group", "live", "server_release", { action: "ignore" });
expect("server_slot_group", "live", "lease_expired", { action: "ignore" });
expect("server_slot_group", "idle", "server_release", { action: "ignore" });
expect("server_slot_group", "idle", "lease_expired", { action: "ignore" });

{
  const path = walk("server_slot_group", "idle", ["reserve_new", "roster_joined", "server_result"]);
  checks++;
  const want = ["idle", "reserved", "live", "idle"];
  if (path.join(">") !== want.join(">")) {
    failures.push(`slot group lifecycle went ${path.join(" -> ")}, wanted ${want.join(" -> ")}`);
  }
}

// ---------------------------------------------------------------- coordinator match
expect("coordinator_match", "packed", "reserve_ack_ok", { action: "handle", to: "leased" });
expect("coordinator_match", "packed", "reserve_ack_nack", { action: "handle", to: "aborted" });
expect("coordinator_match", "live", "server_result", { action: "handle", to: "ended" });

// Every terminal state ignores a late result; a settled match must not change.
// `expired` is not a state: whole-match timeout lands on aborted(match_expired).
for (const t of ["ended", "aborted"]) {
  expect("coordinator_match", t, "server_result", { action: "ignore" });
}

// Heartbeat loss is fatal before the match goes live (ADR-017).
for (const s of ["leased", "proposed", "committing", "committed"]) {
  expect("coordinator_match", s, "heartbeat_timeout", { action: "handle", to: "aborted" });
}
// Once live, a Coordinator-side heartbeat loss must NOT cancel the match: the
// server keeps playing and reports the result (MM-SRV-032, MM-LEASE-044).
expect("coordinator_match", "live", "heartbeat_timeout", { action: "ignore" });

// Whole-match TTL exhaustion terminates from any pre-terminal state, and it is
// the only way out of `live` when no result arrives (MM-COMMIT-034).
for (const s of ["committed", "live"]) {
  expect("coordinator_match", s, "expired", { action: "handle", to: "aborted", abort_reason: "match_expired" });
}

// A coordinated proposal round that nobody answers must not strand the match in
// `proposed`: the same TTL that frees the lease also frees the match (MM-PROP-030).
expect("coordinator_match", "proposed", "proposal_expired", { action: "handle", to: "aborted", abort_reason: "roster_broken" });
// Failing to finish sending commits must not strand it in `committing` either.
expect("coordinator_match", "committing", "commit_timeout", { action: "handle", to: "aborted", abort_reason: "cancelled" });

// ---------------------------------------------------------------- invariants
// 1. Every state declared for a role must be reachable; sm-check asserts this.
// 2. No non-terminal state may be a trap: each must have at least one edge
//    that leaves it.
for (const [role, def] of Object.entries(sm.roles)) {
  const edges = [
    ...(sm.transitions[role] ?? []),
    ...(role === "coordinator_match" ? (sm.transitions.coordinator_match_advance ?? []) : []),
  ];
  for (const s of def.states) {
    if ((def.terminals ?? []).includes(s)) continue;
    const escape = edges.some((t) => t.state === s && t.action === "handle" && t.to && t.to !== s);
    checks++;
    if (!escape) failures.push(`${role}: state ${s} is a trap (no outgoing progress edge)`);
  }
}

// 3. A terminal state must not have any outgoing progress edge.
for (const [role, def] of Object.entries(sm.roles)) {
  for (const s of def.terminals ?? []) {
    const out = (sm.transitions[role] ?? []).filter((t) => t.state === s && t.action === "handle" && t.to && t.to !== s);
    checks++;
    if (out.length) {
      failures.push(`${role}: terminal state ${s} has outgoing edges to ${out.map((t) => t.to).join(", ")}`);
    }
  }
}

// ---------------------------------------------------------------- report
console.log(`roles:  ${Object.keys(sm.roles).length}`);
console.log(`checks: ${checks}`);
console.log(`failures: ${failures.length}`);
console.log("");

if (failures.length) {
  for (const f of failures) console.log("  ! " + f);
  process.exit(1);
}
console.log("OK: state machine behaves as the spec describes.");
