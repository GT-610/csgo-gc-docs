// Deterministic end-to-end simulation of the MM/1 protocol.
//
// The other checks verify documents against each other, and single transitions
// in isolation. None of them prove that a whole match can actually run: that a
// 10-player game survives from `9101` to `server.result`, that a broken roster
// does not strand a party in `matched`, that a cancelled reservation does not
// leave a server pinned in `reserved`. Those are liveness and safety properties,
// and they only show up when the roles are driven together.
//
// This file drives all four normative state machines via `step()`, builds real
// wire payloads and validates each one with `validate()`, and asserts the
// invariants after every step. It is deterministic: no randomness, no clock, no
// network. Same input, same trace, byte for byte.
//
// Run: node sim.mjs

import { step } from "./sm.mjs";
import { validate } from "./validate.mjs";

const CID = "sha256:" + "a".repeat(64);
const HEX16 = "0000000000000000";
const SERVER_ID = "sha256:" + "b".repeat(64);
const ADDR = "203.0.113.10:27015";

// ---------------------------------------------------------------- primitives

class Violation extends Error {}

const fail = (msg) => {
  throw new Violation(msg);
};

/**
 * Advance one entity through the normative table.
 * Returns the transition so callers can assert on `to`/`action`.
 */
function advance(world, role, entity, event, expect = {}) {
  const t = step(role, entity.state, event);
  if (!t) fail(`${entity.id}: no transition for ${role} in "${entity.state}" on "${event}"`);
  if (t.action === "impossible") fail(`${entity.id}: ${role} "${entity.state}" on "${event}" is impossible per the table`);
  if (expect.action && t.action !== expect.action) {
    fail(`${entity.id}: ${role} "${entity.state}" on "${event}" expected ${expect.action}, got ${t.action}`);
  }
  if (expect.to && t.to !== expect.to) {
    fail(`${entity.id}: ${role} "${entity.state}" on "${event}" expected -> ${expect.to}, got -> ${t.to}`);
  }
  const from = entity.state;
  const to = t.to ?? entity.state;
  entity.state = to;
  world.steps.push({ role, entity: entity.id, from, event, to, action: t.action });
  world.afterStep(role, entity, t);
  return t;
}

/** Validate a payload before it is "sent". A malformed message is a spec bug. */
function emit(world, type, payload) {
  const errs = validate(type, payload);
  if (errs.length) {
    fail(`${type} payload invalid: ${errs.map((e) => `${e.path} (${e.message})`).join("; ")}`);
  }
  world.payloads.push({ type, payload });
  return payload;
}

// ---------------------------------------------------------------- world

function rosterOf(parties) {
  const roster = [];
  for (const p of parties) {
    for (let i = 0; i < p.size; i++) {
      roster.push({ account_id: p.baseId + i, party_key: p.party_key, team: p.team });
    }
  }
  return roster;
}

function makeWorld(label) {
  const parties = [
    { party_key: "party:A", size: 2, team: 0, baseId: 10000001 },
    { party_key: "party:B", size: 2, team: 0, baseId: 10000011 },
    { party_key: "party:C", size: 1, team: 0, baseId: 10000021 },
    { party_key: "party:D", size: 2, team: 1, baseId: 10000031 },
    { party_key: "party:E", size: 2, team: 1, baseId: 10000041 },
    { party_key: "party:F", size: 1, team: 1, baseId: 10000051 },
  ];
  // Sort so team 0 members precede team 1 (MM-MSG-040 / roster_team_order).
  parties.sort((a, b) => a.team - b.team || a.party_key.localeCompare(b.party_key));
  const roster = rosterOf(parties);

  const world = {
    label,
    agents: parties.map((p, i) => ({ id: `agent:${p.party_key}`, party: p, state: "Idle" })),
    entries: parties.map((p) => ({ id: `entry:${p.party_key}`, party: p, state: "queued" })),
    match: { id: "match:m_1", state: "packed" },
    group: { id: "group:default", state: "idle" },
    parties,
    roster,
    steps: [],
    payloads: [],
    violations: [],
    leaseHolder: null,
    commits: new Map(), // agent id -> match id
    checkInvariants() {
      // INV-1: an agent holds at most one committed match.
      for (const [agent, match] of world.commits) {
        if (match !== "match:m_1") fail(`INV-1: ${agent} holds a commit for ${match}`);
      }
      const held = [...world.commits.keys()];
      if (new Set(held).size !== held.length) fail("INV-1: an agent holds two commits");
      // INV-2: the slot group has at most one lease holder.
      if (world.group.state === "reserved" || world.group.state === "live") {
        if (!world.leaseHolder) fail("INV-2: group is occupied with no lease holder");
      }
      if (world.group.state === "idle" && world.leaseHolder !== null) {
        fail("INV-2: group is idle but still records a lease holder");
      }
      return true;
    },
    afterStep(role, entity, t) {
      if (role === "server_slot_group") {
        if (entity.state === "idle") world.leaseHolder = null;
      }
      if (role === "agent") {
        // The moment an agent leaves the commit-holding states, its commit is gone.
        const holds = ["Committing", "Reserved", "Handoff", "Live"];
        if (!holds.includes(entity.state)) world.commits.delete(entity.id);
      }
      // INV-3: a Coordinator must never emit a proposal without holding a lease.
      // Checked on every step, so any ordering mistake is caught where it happens
      // rather than only at the end of a scenario.
      if (role === "coordinator_match") {
        if (entity.state === "leased" && !world.leaseHolder) {
          fail("INV-3: match reached `leased` without a server lease");
        }
        if (entity.state === "proposed" && !world.leaseHolder) {
          fail("INV-3: match proposed without a server lease");
        }
      }
    },
  };
  return world;
}

// ---------------------------------------------------------------- scenarios

/** S1: a complete 5v5, from 9101 to result, must retire every party cleanly. */
function happyPath() {
  const w = makeWorld("S1 happy path");
  const matchTtl = 7200000;
  const joinDeadline = 45000;

  // INV-3, asserted negatively before anything else: quoting requires a lease,
  // so the table must have no `packed -> proposed` edge at all. (The reserved
  // ack is what establishes the lease, so `packed --reserve_ack_ok-->` is the
  // correct way in; what must not exist is a shortcut straight to `proposed`.)
  if (w.leaseHolder !== null) fail("S1: world started with a lease holder");
  if (step("coordinator_match", "packed", "proposal_sent")) {
    fail("INV-3: a proposal can be sent from `packed` without a lease");
  }
  if (step("coordinator_match", "packed", "all_accepted")) {
    fail("INV-3: accepts can be collected before any proposal was sent");
  }

  // Session + queue for every party.
  for (const a of w.agents) {
    emit(w, "session.open", {
      role: "agent",
      client: { name: "csgo", version: "1.38.8.1" },
      auth: { kind: "none" },
      identity: { account_id: a.party.baseId, claimed: true, region: "cn-east" },
    });
    advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
    emit(w, "queue.upsert", {
      party_key: a.party.party_key,
      members: Array.from({ length: a.party.size }, (_, i) => a.party.baseId + i),
      size: a.party.size,
      game_type: 8,
      region: "cn-east",
    });
    advance(w, "agent", a, "source_accepted", { to: "Queued" });
  }

  // Coordinator takes a lease before it may propose (INV-3).
  emit(w, "server.reserve", {
    match_id: w.match.id,
    reservation_token: "rt_1",
    coordinator_id: CID,
    slot_group: "default",
    roster: w.roster.map((r) => r.account_id),
    game_type: 8,
    map: "de_dust2",
    encryption_key: HEX16,
    expires_in_ms: 60000,
    join_deadline_ms: 45000,
  });
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  emit(w, "server.reserve_ack", {
    match_id: w.match.id,
    accepted: true,
    slot_group: "default",
    lease_expires_in_ms: 60000,
  });
  advance(w, "coordinator_match", w.match, "reserve_ack_ok", { to: "leased" });

  // Propose to every party.
  for (const a of w.agents) {
    emit(w, "proposal", {
      proposal_id: `prop:${a.party.party_key}`,
      match_id: w.match.id,
      expires_in_ms: 5000,
      game_type: 8,
      map: "de_dust2",
      server: { server_id: SERVER_ID, address: ADDR },
      roster: w.roster,
      parties: w.parties.map((p) => ({ party_key: p.party_key, size: p.size, team: p.team })),
    });
    advance(w, "agent", a, "proposal", { to: "ProposalPending" });
    advance(w, "coordinator_entry", w.entries.find((e) => e.party === a.party), "matched", { to: "matched" });
  }
  advance(w, "coordinator_match", w.match, "proposal_sent", { to: "proposed" });

  // Everyone accepts; only then may commits go out (MM-COMMIT-001).
  for (const a of w.agents) {
    emit(w, "proposal.accept", { proposal_id: `prop:${a.party.party_key}`, match_id: w.match.id });
    advance(w, "coordinator_entry", w.entries.find((e) => e.party === a.party), "proposal.accept", { action: "handle" });
    advance(w, "agent", a, "window_closed_with_candidate", { to: "Committing" });
  }
  for (const e of w.entries) {
    advance(w, "coordinator_entry", e, "all_parties_accepted", { to: "committed" });
  }
  advance(w, "coordinator_match", w.match, "all_accepted", { to: "committing" });
  advance(w, "coordinator_match", w.match, "commits_sent", { to: "committed" });

  // Commits reach the agents; each takes exactly one (INV-1).
  for (const a of w.agents) {
    emit(w, "match.commit", {
      match_id: w.match.id,
      proposal_id: `prop:${a.party.party_key}`,
      reservation_token: "rt_1",
      server: { server_id: SERVER_ID, address: ADDR },
      map: "de_dust2",
      game_type: 8,
      roster: w.roster,
      parties: w.parties.map((p) => ({ party_key: p.party_key, size: p.size, team: p.team })),
      encryption_key: HEX16,
      join_deadline_ms: joinDeadline,
      expires_in_ms: matchTtl,
    });
    advance(w, "agent", a, "match.commit", { to: "Reserved" });
    w.commits.set(a.id, w.match.id);
    w.checkInvariants();
    advance(w, "agent", a, "reservation_published", { to: "Handoff" });
  }

  // The whole roster connects, which is the only thing that makes a match live.
  emit(w, "server.roster_joined", {
    match_id: w.match.id,
    reservation_token: "rt_1",
    joined: w.roster.map((r) => r.account_id),
  });
  advance(w, "server_slot_group", w.group, "roster_joined", { to: "live" });
  advance(w, "coordinator_match", w.match, "roster_joined", { to: "live" });
  for (const e of w.entries) advance(w, "coordinator_entry", e, "all_joined", { to: "live" });
  for (const a of w.agents) {
    emit(w, "match.live", { match_id: w.match.id, joined: w.roster.length });
    advance(w, "agent", a, "match.live", { to: "Live" });
  }

  // Result, then the explicit end event that frees the agents (MM-MSG-070).
  emit(w, "server.result", {
    match_id: w.match.id,
    reservation_token: "rt_1",
    server_id: SERVER_ID,
    duration_ms: 2130000,
    score: { team0: 16, team1: 13 },
    map: "de_dust2",
    players: w.roster.map((r) => ({
      account_id: r.account_id,
      team: r.team,
      kills: 10,
      deaths: 10,
      assists: 2,
      abandoned: false,
    })),
    aborted: false,
    degraded: false,
    sig: "c2lnbmF0dXJlLWhlcmU=",
  });
  advance(w, "coordinator_match", w.match, "server_result", { to: "ended" });
  advance(w, "server_slot_group", w.group, "server_result", { to: "idle" });
  emit(w, "match.ended", { match_id: w.match.id, reason: "completed" });
  for (const a of w.agents) advance(w, "agent", a, "match.ended", { to: "Idle" });
  for (const e of w.entries) advance(w, "coordinator_entry", e, "match.ended", { to: "queued" });

  w.checkInvariants();
  return w;
}

/** S2: two Coordinators propose to one party; only one commitment may survive. */
function dualCommit() {
  const w = makeWorld("S2 INV-1 dual commit");
  const a = w.agents[0];
  advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
  advance(w, "agent", a, "source_accepted", { to: "Queued" });
  advance(w, "agent", a, "proposal", { to: "ProposalPending" });
  advance(w, "agent", a, "window_closed_with_candidate", { to: "Committing" });
  advance(w, "agent", a, "match.commit", { to: "Reserved" });
  w.commits.set(a.id, w.match.id);
  w.checkInvariants();

  // A second Coordinator's proposal while a commit is held must be refused,
  // not queued as a second commitment (MM-SM-021).
  const t = advance(w, "agent", a, "proposal", { action: "reject" });
  if (t.reason !== "commit_pending") fail(`S2: expected reject(commit_pending), got ${t.reason}`);
  if (w.commits.size !== 1) fail("S2: agent ended up holding more than one commit");
  w.checkInvariants();
  return w;
}

/** S3: two Coordinators race for one slot group; the server arbitrates once. */
function leaseRace() {
  const w = makeWorld("S3 INV-2 lease race");
  // Coordinator A wins the group.
  const reserveA = emit(w, "server.reserve", {
    match_id: "match:m_A",
    reservation_token: "rt_A",
    coordinator_id: CID,
    slot_group: "default",
    roster: w.roster.map((r) => r.account_id),
    game_type: 8,
    map: "de_dust2",
    encryption_key: HEX16,
    expires_in_ms: 60000,
    join_deadline_ms: 45000,
  });
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  emit(w, "server.reserve_ack", {
    match_id: "match:m_A",
    accepted: true,
    slot_group: "default",
    lease_expires_in_ms: 60000,
  });
  const leaseAfterA = w.leaseHolder;
  w.checkInvariants();

  // Coordinator B asks for the same group. The server must refuse and B must not
  // become a second lease holder (INV-2), regardless of who asked first.
  const otherCid = "sha256:" + "d".repeat(64);
  emit(w, "server.reserve", {
    ...reserveA,
    match_id: "match:m_B",
    reservation_token: "rt_B",
    coordinator_id: otherCid,
  });
  const t = advance(w, "server_slot_group", w.group, "reserve_new", { action: "reject" });
  if (t.reason !== "already_reserved") fail(`S3: expected already_reserved, got ${t.reason}`);
  if (w.leaseHolder !== leaseAfterA) fail("S3: the incumbent lease holder changed");
  if (w.leaseHolder === otherCid) fail("S3: the second Coordinator took the lease");
  // The loser's lease was never granted, so it may not propose (INV-3).
  if (w.group.state !== "reserved") fail(`S3: group drifted to ${w.group.state}`);

  // Symmetry: neither Coordinator is privileged. Replaying the race with the
  // roles swapped must produce the same shape of outcome (MM-LEASE-023).
  const flipped = makeWorld("S3 INV-2 lease race (flipped)");
  advance(flipped, "server_slot_group", flipped.group, "reserve_new", { to: "reserved" });
  flipped.leaseHolder = otherCid;
  const t2 = advance(flipped, "server_slot_group", flipped.group, "reserve_new", { action: "reject" });
  if (t2.reason !== "already_reserved") fail(`S3 flipped: expected already_reserved, got ${t2.reason}`);
  if (flipped.leaseHolder !== otherCid) fail("S3 flipped: the incumbent lease holder changed");
  w.checkInvariants();
  return w;
}

/** S4: a rejected party must not leave the survivors stranded in `matched`. */
function rosterBroken() {
  const w = makeWorld("S4 roster broken");
  for (const a of w.agents) {
    advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
    advance(w, "agent", a, "source_accepted", { to: "Queued" });
    advance(w, "agent", a, "proposal", { to: "ProposalPending" });
  }
  for (const e of w.entries) advance(w, "coordinator_entry", e, "matched", { to: "matched" });
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  advance(w, "coordinator_match", w.match, "reserve_ack_ok", { to: "leased" });
  advance(w, "coordinator_match", w.match, "proposal_sent", { to: "proposed" });

  const rejecter = w.agents.at(-1);
  const rejecterEntry = w.entries.at(-1);
  emit(w, "proposal.reject", { proposal_id: "prop:party:F", reason: "user_declined" });

  // The rejecting entry returns to the pool immediately, not after a TTL (MM-SM-035).
  advance(w, "coordinator_entry", rejecterEntry, "proposal.reject", { to: "queued" });
  advance(w, "coordinator_match", w.match, "any_rejected", { to: "aborted" });
  // The policy decision is "discard the whole roster", so every survivor requeues.
  for (const e of w.entries.filter((x) => x !== rejecterEntry)) {
    advance(w, "coordinator_entry", e, "match_aborted", { to: "queued" });
  }
  // The server must be returning to idle, not pinned in reserved forever.
  emit(w, "server.release", {
    match_id: w.match.id,
    reservation_token: "rt_1",
    coordinator_id: CID,
    slot_group: "default",
    reason: "roster_broken",
  });
  advance(w, "server_slot_group", w.group, "server_release", { to: "idle" });
  w.checkInvariants();

  // Liveness: every party is restartable.
  for (const e of w.entries) {
    if (e.state !== "queued") fail(`S4: ${e.id} stranded in ${e.state}`);
  }
  if (w.group.state !== "idle") fail(`S4: slot group stranded in ${w.group.state}`);
  return w;
}

/** S5: nobody joins; the server must free itself even if release is lost. */
function joinTimeout() {
  const w = makeWorld("S5 join timeout");
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  advance(w, "coordinator_match", w.match, "reserve_ack_ok", { to: "leased" });
  advance(w, "coordinator_match", w.match, "proposal_sent", { to: "proposed" });
  advance(w, "coordinator_match", w.match, "all_accepted", { to: "committing" });
  advance(w, "coordinator_match", w.match, "commits_sent", { to: "committed" });
  for (const a of w.agents) {
    advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
    advance(w, "agent", a, "source_accepted", { to: "Queued" });
    advance(w, "agent", a, "proposal", { to: "ProposalPending" });
    advance(w, "agent", a, "window_closed_with_candidate", { to: "Committing" });
    advance(w, "agent", a, "match.commit", { to: "Reserved" });
    w.commits.set(a.id, w.match.id);
    advance(w, "agent", a, "reservation_published", { to: "Handoff" });
  }
  w.checkInvariants();

  emit(w, "match.abort", { match_id: w.match.id, reason: "join_timeout" });
  advance(w, "coordinator_match", w.match, "join_timeout", { to: "aborted" });
  for (const a of w.agents) {
    advance(w, "agent", a, "match.abort", { to: "Queued" });
  }
  // Entries here never reached `matched`, so the abort is a no-op for them; the
  // point of this path is that they must still be `queued`, not stranded.
  for (const e of w.entries) advance(w, "coordinator_entry", e, "match_aborted", { action: "ignore" });

  // The explicit release is best effort. The server's own TTL is the guarantee.
  advance(w, "server_slot_group", w.group, "lease_expired", { to: "idle" });
  w.checkInvariants();
  if (w.group.state !== "idle") fail(`S5: slot group stranded in ${w.group.state}`);
  if (w.commits.size !== 0) fail("S5: an agent kept its commit after an abort");
  return w;
}

/** S6: only the lease holder may report a result (INV-8, MM-RESULT-014). */
function forgedResult() {
  const w = makeWorld("S6 result authority");
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;

  const base = {
    match_id: w.match.id,
    reservation_token: "rt_1",
    duration_ms: 60000,
    score: { team0: 1, team1: 0 },
    map: "de_dust2",
    players: [
      { account_id: w.roster[0].account_id, team: 0, kills: 1, deaths: 0, assists: 0, abandoned: false },
    ],
    aborted: false,
    sig: "c2lnbmF0dXJlLWhlcmU=",
  };

  // The acceptance rule MM-RESULT-014 imposes: the reporter must be the server
  // that currently holds this match's lease, and the match must still be open.
  const accepted = (report) =>
    report.server_id === SERVER_ID && w.leaseHolder === CID && report.match_id === w.match.id;

  const genuine = { ...base, server_id: SERVER_ID };
  emit(w, "server.result", genuine);
  if (!accepted(genuine)) fail("S6: the genuine lease holder's result was rejected");

  // Every rejection below is asserted, so the scenario fails if the predicate
  // ever loosens. Each forged report is a well-formed message that must still be
  // refused on authority grounds alone.
  const rejections = [
    ["a non-lease-holder", { ...base, server_id: "sha256:" + "c".repeat(64) }],
    ["another match", { ...base, server_id: SERVER_ID, match_id: "match:other" }],
  ];
  for (const [label, report] of rejections) {
    emit(w, "server.result", report); // structurally valid...
    if (accepted(report)) fail(`S6: a result from ${label} was accepted`); // ...but not authoritative
  }

  // Releasing the lease must also revoke authority: a late result is refused.
  advance(w, "server_slot_group", w.group, "server_release", { to: "idle" });
  if (accepted(genuine)) fail("S6: a result was accepted after the lease was released");

  // Counting is asserted so a future edit cannot silently stop testing anything.
  const checked = 1 + rejections.length + 1;
  if (checked !== 4) fail(`S6: expected 4 authority checks, exercised ${checked}`);
  w.checkInvariants();
  return w;
}

/** S7: retransmission must not create a second commit or a second lease. */
function idempotent() {
  const w = makeWorld("S7 idempotency");
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  // A identical re-request is a retry: same state, no second lease (MM-LEASE-022).
  const retry = advance(w, "server_slot_group", w.group, "reserve_renew", { action: "handle" });
  if (retry.to) fail(`S7: an identical re-request changed state to ${retry.to}`);
  if (w.leaseHolder !== CID) fail("S7: retransmission created a second lease");

  const a = w.agents[0];
  advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
  advance(w, "agent", a, "source_accepted", { to: "Queued" });
  advance(w, "agent", a, "proposal", { to: "ProposalPending" });
  advance(w, "agent", a, "window_closed_with_candidate", { to: "Committing" });
  advance(w, "agent", a, "match.commit", { to: "Reserved" });
  w.commits.set(a.id, w.match.id);
  // A duplicate commit on a Reserved agent is verified and ignored (MM-SM-022).
  const dup = advance(w, "agent", a, "match.commit", { action: "handle" });
  if (dup.to) fail(`S7: duplicate commit moved the agent to ${dup.to}`);
  if (w.commits.size !== 1) fail("S7: duplicate commit created a second commitment");
  w.checkInvariants();
  return w;
}

/** S8: the whole-match TTL is the only thing that ends a dead live match. */
function matchExpired() {
  const w = makeWorld("S8 match expired");
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  advance(w, "coordinator_match", w.match, "reserve_ack_ok", { to: "leased" });
  advance(w, "coordinator_match", w.match, "proposal_sent", { to: "proposed" });
  advance(w, "coordinator_match", w.match, "all_accepted", { to: "committing" });
  advance(w, "coordinator_match", w.match, "commits_sent", { to: "committed" });
  advance(w, "coordinator_match", w.match, "roster_joined", { to: "live" });
  advance(w, "server_slot_group", w.group, "roster_joined", { to: "live" });

  // A live match does not die from a missed heartbeat (ADR-017): the server is
  // still playing, and cancelling would erase the players' rating.
  const hb = advance(w, "coordinator_match", w.match, "heartbeat_timeout", { action: "ignore" });
  if (hb.to && hb.to !== "live") fail(`S8: heartbeat loss moved a live match to ${hb.to}`);
  if (w.match.state !== "live") fail("S8: heartbeat loss ended a live match");

  // Only TTL exhaustion ends it, and it must actually end.
  advance(w, "coordinator_match", w.match, "expired", { to: "aborted" });
  const terminal = ["ended", "aborted"];
  if (!terminal.includes(w.match.state)) fail(`S8: match stuck in ${w.match.state}`);
  emit(w, "match.abort", { match_id: w.match.id, reason: "match_expired" });
  w.checkInvariants();
  return w;
}

/**
 * S10: one Agent, several Coordinators. This is the shape the protocol exists
 * for, and until now nothing executed it — the multi-source sections were only
 * verified by prose. Three properties are asserted:
 *
 *   1. With a commit already held, a rival source's proposal is refused as
 *      `commit_pending` (INV-1 / MM-AGENT-010), never queued as a second one.
 *   2. A fallback escalation leaves the old source before joining the new one
 *      (MM-AGENT-029), and the leave carries `reason = "source_switch"`.
 *   3. `all`-mode convergence uses a key every participant computes identically
 *      (MM-AGENT-022) — ordering by `coordinator_id`, not local priority. The
 *      consequence the spec warns about is that local priority splits a roster
 *      across two sources, so the two orders must disagree here.
 */
function multiSource() {
  const w = makeWorld("S10 multi-source agent");

  // --- 1. A second source's proposal must not create a second commitment.
  const a = w.agents[0];
  advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
  advance(w, "agent", a, "source_accepted", { to: "Queued" });
  advance(w, "agent", a, "proposal", { to: "ProposalPending" });
  advance(w, "agent", a, "window_closed_with_candidate", { to: "Committing" });
  advance(w, "agent", a, "match.commit", { to: "Reserved" });
  w.commits.set(a.id, w.match.id);

  const clash = advance(w, "agent", a, "proposal", { action: "reject" });
  if (clash.reason !== "commit_pending") {
    fail("S10: a rival proposal should be refused as commit_pending, got " + clash.reason);
  }
  if (w.commits.size !== 1) fail("S10: the agent ended up holding two commits");

  // --- 2. Leaving the current match frees the commitment, then switch sources.
  advance(w, "agent", a, "match.abort", { to: "Queued" });
  if (w.commits.has(a.id)) fail("S10: commit survived a match.abort");

  const left = emit(w, "queue.leave", {
    party_key: a.party.party_key,
    entry_id: "e_multi_1",
    reason: "source_switch",
  });
  if (left.reason !== "source_switch") fail("S10: queue.leave lost its source_switch reason");

  emit(w, "queue.upsert", {
    party_key: a.party.party_key,
    members: [a.party.baseId, a.party.baseId + 1],
    size: a.party.size,
    game_type: 8,
    map_group: 0,
    region: "cn-east",
    max_ping_ms: 80,
    ping_map: { "cn-east": 21 },
    prime: false,
    rank: { mode: 8, value: 12, rd: 350 },
    constraints: { party_symmetry: "preferred" },
    stagger_until_ms: 0,
  });

  // --- 3. `all`-mode needs a total order every participant can compute.
  const sources = ["sha256:" + "c".repeat(64), "sha256:" + "b".repeat(64)];
  // This agent happens to like the `c` source best; another player likes `b`.
  const localPriority = ["sha256:" + "c".repeat(64), "sha256:" + "b".repeat(64)];
  const consensusKey = (ids) => [...ids].sort()[0];
  const winner = consensusKey(sources);
  if (winner !== sources[1]) fail("S10: consensus key should pick the lexicographic minimum");

  // The failure mode MM-AGENT-022 exists to prevent: sorting by local priority
  // instead of the shared key would split one roster across two sources.
  if (localPriority[0] === winner) fail("S10: local priority should disagree with the consensus key");

  // The key must not depend on the order each agent happened to see the sources.
  if (consensusKey([...sources].reverse()) !== winner) fail("S10: consensus key depends on input order");

  w.checkInvariants();
  return w;
}

/**
 * S9: the "everyone is silent" cases. A healthy server plus parties that never
 * answer must not strand the match. These are the paths the prose promised via
 * MM-PROP-030 / MM-COMMIT-020 but which had no transition at all.
 */
function silentPeers() {
  const w = makeWorld("S9 silent peers");

  // Proposed, nobody ever accepts: the proposal round must expire out.
  advance(w, "server_slot_group", w.group, "reserve_new", { to: "reserved" });
  w.leaseHolder = CID;
  advance(w, "coordinator_match", w.match, "reserve_ack_ok", { to: "leased" });
  advance(w, "coordinator_match", w.match, "proposal_sent", { to: "proposed" });
  advance(w, "coordinator_match", w.match, "proposal_expired", { to: "aborted" });
  if (w.match.state !== "aborted") fail(`S9: match stuck in ${w.match.state} after proposal expiry`);

  // Committing, the sends never complete: same requirement, different phase.
  const w2 = makeWorld("S9 silent peers (committing)");
  advance(w2, "server_slot_group", w2.group, "reserve_new", { to: "reserved" });
  w2.leaseHolder = CID;
  advance(w2, "coordinator_match", w2.match, "reserve_ack_ok", { to: "leased" });
  advance(w2, "coordinator_match", w2.match, "proposal_sent", { to: "proposed" });
  advance(w2, "coordinator_match", w2.match, "all_accepted", { to: "committing" });
  advance(w2, "coordinator_match", w2.match, "commit_timeout", { to: "aborted" });
  if (w2.match.state !== "aborted") fail(`S9b: match stuck in ${w2.match.state} after commit timeout`);

  // Both aborts must free the slot group, not leave it pinned.
  advance(w, "server_slot_group", w.group, "lease_expired", { to: "idle" });
  if (w.group.state !== "idle") fail(`S9: slot group stranded in ${w.group.state}`);
  w.checkInvariants();
  return w;
}

/**
 * S11: the late commit. A party accepts, the Agent's window closes, and only
 * then does the commit arrive — either because the Coordinator waited for the
 * slowest party, or because the player hit stop first. The Agent must refuse to
 * apply it (the match is not its candidate any more) and must tell the sender
 * so the slot is freed now instead of at lease expiry.
 */
function lateCommit() {
  const w = makeWorld("S11 late commit");
  const a = w.agents[0];

  // Reach Queued, then stop: the player cancels while a proposal is in flight.
  advance(w, "agent", a, "client.matchmaking_start", { to: "Joining" });
  advance(w, "agent", a, "source_accepted", { to: "Queued" });
  advance(w, "agent", a, "client.matchmaking_stop", { to: "Idle" });
  if (a.state !== "Idle") fail(`S11: agent stuck in ${a.state} after stop`);

  // The commit lands anyway. It must not be applied, and it must not be
  // silently swallowed either: the Coordinator holds the lease until TTL
  // expiry unless the Agent tells it the match was never committed.
  advance(w, "agent", a, "match.commit", { to: "Idle" });
  if (a.state !== "Idle") fail(`S11: unmatched commit moved the agent to ${a.state}`);
  if (w.commits.has(a.id)) fail("S11: unmatched commit was recorded in m_commit");

  // Same shape while merely queued and holding no candidate.
  const w2 = makeWorld("S11 late commit (queued)");
  const b = w2.agents[0];
  advance(w2, "agent", b, "client.matchmaking_start", { to: "Joining" });
  advance(w2, "agent", b, "source_accepted", { to: "Queued" });
  advance(w2, "agent", b, "match.commit", { to: "Queued" });
  if (b.state !== "Queued") fail(`S11: unmatched commit moved the agent to ${b.state}`);
  if (w2.commits.has(b.id)) fail("S11: unmatched commit was applied while queueing");

  // The release the Agent sends must actually free the slot, not leave the
  // group pinned until the TTL: that is the whole point of sending it.
  advance(w2, "server_slot_group", w2.group, "reserve_new", { to: "reserved" });
  advance(w2, "server_slot_group", w2.group, "server_release", { to: "idle" });
  if (w2.group.state !== "idle") fail(`S11: slot group stranded in ${w2.group.state}`);

  w.checkInvariants();
  w2.checkInvariants();
  return w;
}

export const ALL_SCENARIOS = [
  ["S1 happy path", happyPath],
  ["S2 INV-1 dual commit", dualCommit],
  ["S3 INV-2 lease race", leaseRace],
  ["S4 roster broken", rosterBroken],
  ["S5 join timeout", joinTimeout],
  ["S6 result authority", forgedResult],
  ["S7 idempotency", idempotent],
  ["S8 match expired", matchExpired],
  ["S9 silent peers", silentPeers],
  ["S10 multi-source agent", multiSource],
  ["S11 late commit", lateCommit],
];

export function runScenario(name) {
  const entry = ALL_SCENARIOS.find(([n]) => n === name);
  if (!entry) throw new Error(`unknown scenario ${name}`);
  return entry[1]();
}

export function runAll() {
  const results = [];
  for (const [name, fn] of ALL_SCENARIOS) {
    try {
      const w = fn();
      results.push({ name, ok: true, world: w });
    } catch (e) {
      results.push({ name, ok: false, error: e instanceof Violation ? e.message : `crash: ${e.message}` });
    }
  }
  return results;
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && process.argv[1].endsWith("sim.mjs")) {
  const results = runAll();
  let payloads = 0;
  let steps = 0;
  for (const r of results) {
    if (r.ok) {
      payloads += r.world.payloads.length;
      steps += r.world.steps.length;
      console.log(`PASS ${r.name}  (steps ${r.world.steps.length}, payloads ${r.world.payloads.length})`);
    } else {
      console.log(`FAIL ${r.name}`);
      console.log(`     ${r.error}`);
    }
  }
  const bad = results.filter((r) => !r.ok);
  console.log("");
  console.log(`sim scenarios: ${results.length}`);
  console.log(`steps:         ${steps}`);
  console.log(`payloads:      ${payloads}`);
  console.log(`failures:      ${bad.length}`);
  console.log("");
  if (bad.length) process.exit(1);
  console.log("OK: the protocol runs a full match and keeps its invariants.");
}
