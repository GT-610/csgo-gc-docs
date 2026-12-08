// Executable test vectors for MM/1.
//
// Every vector is {type, payload, expect: "ok"|"reject", why, req}. They are
// derived from the normative rules in messages.md; where a rule cannot be
// expressed in schema.json (cross-field constraints, ordering, semantic
// constraints), the vector still asserts the intended outcome so that an
// implementation cannot silently accept it.
//
// Run: node vectors.mjs

import { validate } from "./validate.mjs";

const CID = "sha256:" + "a".repeat(64);
const HEX16 = "0000000000000000";

const base = {
  sessionOpen: {
    role: "agent",
    client: { name: "csgo_gc", version: "1.4.0" },
    caps: [],
    auth: { kind: "none" },
    identity: { account_id: 12345678, claimed: true },
  },
  queueUpsert: {
    party_key: "lobby:109775241234567890",
    members: [12345678, 12345679],
    size: 2,
    game_type: 8,
    region: "cn-east",
    max_ping_ms: 80,
    ping_map: { "cn-east": 21 },
  },
  proposal: {
    proposal_id: "p_1",
    match_id: "m_1",
    expires_in_ms: 3000,
    game_type: 8,
    map: "de_dust2",
    server: { server_id: CID, address: "203.0.113.10:27015" },
    roster: [
      { account_id: 12345678, party_key: "lobby:A", team: 0 },
      { account_id: 12345679, party_key: "lobby:A", team: 0 },
    ],
    parties: [{ party_key: "lobby:A", size: 2, team: 0 }],
  },
  commit: {
    match_id: "m_1",
    proposal_id: "p_1",
    reservation_token: "rt_1",
    server: { server_id: CID, address: "203.0.113.10:27015" },
    map: "de_dust2",
    game_type: 8,
    roster: [
      { account_id: 12345678, party_key: "lobby:A", team: 0 },
      { account_id: 12345679, party_key: "lobby:A", team: 0 },
    ],
    parties: [{ party_key: "lobby:A", size: 2, team: 0 }],
    encryption_key: HEX16,
    join_deadline_ms: 45000,
    expires_in_ms: 120000,
  },
  reserve: {
    match_id: "m_1",
    reservation_token: "rt_1",
    coordinator_id: CID,
    slot_group: "default",
    roster: [12345678, 12345679],
    game_type: 8,
    map: "de_dust2",
    encryption_key: HEX16,
    expires_in_ms: 60000,
    join_deadline_ms: 45000,
  },
  register: {
    server_id: CID,
    address: "203.0.113.10:27015",
    region: "cn-east",
    capacity: 10,
    game_types: [8],
    map_pool: ["de_dust2"],
    strict_identity: false,
    sv_lan: true,
  },
  result: {
    match_id: "m_1",
    reservation_token: "rt_1",
    server_id: CID,
    duration_ms: 2130000,
    score: { team0: 16, team1: 13 },
    map: "de_dust2",
    players: [{ account_id: 12345678, team: 0, kills: 21, deaths: 17, assists: 4, abandoned: false }],
    aborted: false,
    sig: "c2lnbmF0dXJlLWhlcmU=",
  },
};

const clone = (o) => JSON.parse(JSON.stringify(o));

const vectors = [];

// ---------------------------------------------------------------- positive
vectors.push({ type: "session.open", payload: base.sessionOpen, expect: "ok", why: "minimal agent session", req: "MM-MSG-010" });
vectors.push({ type: "queue.upsert", payload: base.queueUpsert, expect: "ok", why: "2-party competitive", req: "MM-MSG-021" });
vectors.push({ type: "proposal", payload: base.proposal, expect: "ok", why: "minimal valid proposal", req: "MM-MSG-030" });
vectors.push({ type: "match.commit", payload: base.commit, expect: "ok", why: "commit covering join window", req: "MM-MSG-043" });
vectors.push({ type: "server.reserve", payload: base.reserve, expect: "ok", why: "60s lease request", req: "MM-MSG-054" });
vectors.push({ type: "server.register", payload: base.register, expect: "ok", why: "sv_lan server, no strict identity", req: "MM-MSG-050" });
vectors.push({ type: "server.result", payload: base.result, expect: "ok", why: "normal result", req: "MM-MSG-057" });
vectors.push({ type: "session.ping", payload: {}, expect: "ok", why: "empty payload is legal", req: "MM-MSG-016" });

// ---------------------------------------------------------------- W: envelope-adjacent payload rules
{
  const p = clone(base.sessionOpen);
  p.identity.claimed = false;
  vectors.push({ type: "session.open", payload: p, expect: "reject", why: "claimed must be true", req: "MM-MSG-013" });
}
{
  const p = clone(base.sessionOpen);
  p.identity.account_id = -1;
  vectors.push({ type: "session.open", payload: p, expect: "reject", why: "account id is uint32", req: "MM-MSG-009" });
}
{
  const p = clone(base.sessionOpen);
  p.identity.account_id = 4294967296;
  vectors.push({ type: "session.open", payload: p, expect: "reject", why: "account id overflow", req: "MM-MSG-009" });
}
{
  const p = clone(base.sessionOpen);
  delete p.role;
  vectors.push({ type: "session.open", payload: p, expect: "reject", why: "role is required", req: "MM-MSG-003" });
}
{
  const p = clone(base.sessionOpen);
  p.auth.kind = "telepathy";
  vectors.push({ type: "session.open", payload: p, expect: "reject", why: "unknown auth kind", req: "MM-MSG-010" });
}

{
  const p = clone(base.sessionOpen);
  delete p.identity;
  vectors.push({ type: "session.open", payload: p, expect: "reject", why: "agent sessions require identity", req: "MM-MSG-013" });
}
vectors.push({
  type: "session.open",
  payload: { role: "server", client: { name: "csgo_gc", version: "1.4.0" }, auth: { kind: "server_key", server_id: CID, nonce_sig: "c2ln" } },
  expect: "ok",
  why: "server sessions carry no identity",
  req: "MM-MSG-011",
});
// ---------------------------------------------------------------- Q: queue
{
  const p = clone(base.queueUpsert);
  p.size = 3;
  vectors.push({ type: "queue.upsert", payload: p, expect: "reject", why: "members length must equal size", req: "MM-MSG-021" });
}
{
  const p = clone(base.queueUpsert);
  p.members = [12345678, 12345678];
  vectors.push({ type: "queue.upsert", payload: p, expect: "reject", why: "duplicate members", req: "MM-MSG-020" });
}
{
  const p = clone(base.queueUpsert);
  p.ping_map = { "cn-east": 5000 };
  vectors.push({ type: "queue.upsert", payload: p, expect: "reject", why: "ping above sane ceiling", req: "MM-MSG-022" });
}
{
  const p = clone(base.queueUpsert);
  p.members = [];
  p.size = 1;
  vectors.push({ type: "queue.upsert", payload: p, expect: "reject", why: "empty members", req: "MM-MSG-021" });
}
{
  const p = clone(base.queueUpsert);
  delete p.region;
  vectors.push({ type: "queue.upsert", payload: p, expect: "reject", why: "region required", req: "MM-MSG-003" });
}
vectors.push({
  type: "queue.leave",
  payload: { party_key: "lobby:A", reason: "source_switch" },
  expect: "ok",
  why: "source_switch is a registered reason",
  req: "MM-QUEUE-020",
});
vectors.push({
  type: "queue.leave",
  payload: { party_key: "lobby:A", reason: "i_changed_my_mind" },
  expect: "ok",
  why: "unknown leave reason degrades to user_cancel instead of rejecting the leave (MM-VER-009)",
  req: "MM-MSG-025",
});

// ---------------------------------------------------------------- P: proposal
{
  const p = clone(base.proposal);
  p.expires_in_ms = 60000;
  vectors.push({ type: "proposal", payload: p, expect: "reject", why: "TTL above 10s cap", req: "MM-PROP-010" });
}
{
  const p = clone(base.proposal);
  p.expires_in_ms = 100;
  vectors.push({ type: "proposal", payload: p, expect: "reject", why: "TTL below 500ms floor", req: "MM-PROP-010" });
}
{
  const p = clone(base.proposal);
  p.server.address = "de_dust2.example.com:27015";
  vectors.push({ type: "proposal", payload: p, expect: "reject", why: "address must be ip:port, not a name", req: "MM-MSG-033" });
}
{
  const p = clone(base.proposal);
  p.map = "lobby_mapveto";
  vectors.push({ type: "proposal", payload: p, expect: "reject", why: "veto mode without map_pool", req: "MM-MSG-032" });
}
{
  const p = clone(base.proposal);
  p.map = "lobby_mapveto";
  p.map_pool = ["de_dust2", "de_mirage"];
  vectors.push({ type: "proposal", payload: p, expect: "ok", why: "veto mode with a map pool", req: "MM-MSG-032" });
}
{
  const p = clone(base.proposal);
  p.roster = [];
  vectors.push({ type: "proposal", payload: p, expect: "reject", why: "empty roster", req: "MM-MSG-034" });
}
vectors.push({
  type: "proposal.reject",
  payload: { proposal_id: "p_1", reason: "commit_pending" },
  expect: "ok",
  why: "commit_pending is a registered reason",
  req: "MM-PROP-024",
});
vectors.push({
  type: "proposal.reject",
  payload: { proposal_id: "p_1", reason: "because" },
  expect: "ok",
  why: "unknown reject reason is tolerated and degraded to policy, not rejected (INV-9)",
  req: "MM-MSG-036",
});

// ---------------------------------------------------------------- C: commit
{
  const p = clone(base.commit);
  p.encryption_key = "zz";
  vectors.push({ type: "match.commit", payload: p, expect: "reject", why: "encryption key must be 16 hex", req: "MM-MSG-042" });
}
{
  const p = clone(base.commit);
  p.draft = [];
  vectors.push({ type: "match.commit", payload: p, expect: "ok", why: "non-object draft is dropped, the commit still stands (MM-MSG-041, INV-9)", req: "MM-MSG-041" });
}
{
  const p = clone(base.commit);
  p.expires_in_ms = 1000;
  vectors.push({ type: "match.commit", payload: p, expect: "reject", why: "match must outlive the join window", req: "MM-MSG-043" });
}
{
  const p = clone(base.commit);
  p.join_deadline_ms = 400000;
  vectors.push({ type: "match.commit", payload: p, expect: "reject", why: "join deadline above documented cap", req: "MM-MSG-043" });
}
{
  const p = clone(base.commit);
  p.draft = { map_pool: ["de_dust2", "de_mirage"] };
  vectors.push({ type: "match.commit", payload: p, expect: "ok", why: "draft object is legal", req: "MM-MSG-041" });
}
vectors.push({
  type: "match.abort",
  payload: { match_id: "m_1", reason: "match_expired" },
  expect: "ok",
  why: "match_expired is registered",
  req: "MM-COMMIT-034",
});
vectors.push({
  type: "match.abort",
  payload: { match_id: "m_1", reason: "vibes" },
  expect: "ok",
  why: "unknown abort reason is tolerated and degraded to cancelled, not rejected (INV-9)",
  req: "MM-MSG-045",
});

// ---------------------------------------------------------------- L: lease
{
  const p = clone(base.reserve);
  p.expires_in_ms = 200000;
  vectors.push({ type: "server.reserve", payload: p, expect: "reject", why: "above 120s request cap", req: "MM-MSG-054" });
}
{
  const p = clone(base.reserve);
  p.expires_in_ms = 1000;
  vectors.push({ type: "server.reserve", payload: p, expect: "reject", why: "below 5s floor", req: "MM-MSG-054" });
}
vectors.push({
  type: "server.reserve_ack",
  payload: { match_id: "m_1", accepted: true, slot_group: "default", lease_expires_in_ms: 60000 },
  expect: "ok",
  why: "accepted ack carries a lease ttl",
  req: "MM-MSG-055",
});
vectors.push({
  type: "server.reserve_ack",
  payload: { match_id: "m_1", accepted: false, slot_group: "default", reason: "already_reserved" },
  expect: "ok",
  why: "nack carries a reason",
  req: "MM-LEASE-020",
});

// ---------------------------------------------------------------- S: server
{
  const p = clone(base.register);
  p.strict_identity = true;
  p.sv_lan = true;
  vectors.push({ type: "server.register", payload: p, expect: "reject", why: "strict identity cannot coexist with sv_lan", req: "MM-MSG-050" });
}
{
  const p = clone(base.register);
  delete p.strict_identity;
  vectors.push({ type: "server.register", payload: p, expect: "reject", why: "strict_identity is required", req: "MM-SRV-013" });
}
vectors.push({
  type: "server.heartbeat",
  payload: { state: "idle", players: 0, slot_groups: [{ id: "default", state: "idle", capacity: 10 }] },
  expect: "ok",
  why: "minimal heartbeat",
  req: "MM-SRV-031",
});
vectors.push({
  type: "server.heartbeat",
  payload: { state: "unreachable", players: 0, slot_groups: [{ id: "default", state: "idle", capacity: 10 }] },
  expect: "ok",
  why: "unreachable is the long-poll-broken state",
  req: "MM-SRV-004",
});
{
  const p = clone(base.result);
  delete p.sig;
  vectors.push({ type: "server.result", payload: p, expect: "reject", why: "results must be signed", req: "MM-RESULT-010" });
}
{
  const p = clone(base.result);
  p.players = [];
  vectors.push({ type: "server.result", payload: p, expect: "reject", why: "players must not be empty", req: "MM-RESULT-011" });
}
vectors.push({
  type: "server.roster_joined",
  payload: { match_id: "m_1", reservation_token: "rt_1", joined: [12345678] },
  expect: "ok",
  why: "partial join report",
  req: "MM-ROSTER-021",
});

// `server.release` is the only Coordinator->Server cancel channel: MM-SRV-006
// forbids sending match.* to a Server, so match.abort cannot carry it.
vectors.push({
  type: "server.release",
  payload: {
    match_id: "m_1",
    reservation_token: "rt_1",
    coordinator_id: CID,
    slot_group: "default",
    reason: "join_timeout",
  },
  expect: "ok",
  why: "coordinator cancels a reservation it never filled",
  req: "MM-LEASE-040",
});
{
  const p = {
    match_id: "m_1",
    reservation_token: "rt_1",
    coordinator_id: CID,
    slot_group: "default",
    reason: "join_timeout",
  };
  delete p.coordinator_id;
  vectors.push({ type: "server.release", payload: p, expect: "reject", why: "release must identify the lease holder", req: "MM-MSG-071" });
}

// `match.ended` is what actually returns an Agent from Live to Idle. Without it
// a player who finishes a match can never queue again.
vectors.push({
  type: "match.ended",
  payload: { match_id: "m_1", reason: "completed" },
  expect: "ok",
  why: "normal match completion",
  req: "MM-MSG-070",
});
vectors.push({
  type: "match.ended",
  payload: { match_id: "m_1", reason: "not_a_reason" },
  expect: "ok",
  why: "reason enums are open; an unknown end reason degrades to admin rather than stranding the Agent in Live (MM-VER-009)",
  req: "MM-VER-009",
});

// Degradation is not rejection: a non-object draft keeps the commit alive.
{
  const p = clone(base.commit);
  p.draft = "not-an-object";
  vectors.push({ type: "match.commit", payload: p, expect: "ok", why: "non-object draft is dropped, not rejected (MM-MSG-041)", req: "MM-MSG-041" });
}

// The lease must be present when a reservation is accepted.
vectors.push({
  type: "server.reserve_ack",
  payload: { match_id: "m_1", accepted: true, slot_group: "default" },
  expect: "reject",
  why: "accepted ack without a lease ttl cannot cover the join window",
  req: "MM-MSG-061",
});
// A null reason on an accepted ack is absent, not a violation (MM-WIRE-124).
vectors.push({
  type: "server.reserve_ack",
  payload: { match_id: "m_1", accepted: true, slot_group: "default", lease_expires_in_ms: 60000, reason: null },
  expect: "ok",
  why: "null reason is equivalent to absent (MM-WIRE-124)",
  req: "MM-WIRE-124",
});
{
  const p = clone(base.result);
  p.aborted = true;
  delete p.abort_reason;
  vectors.push({ type: "server.result", payload: p, expect: "reject", why: "an aborted result must state why", req: "MM-MSG-059" });
}
{
  const p = clone(base.result);
  p.degraded = true;
  p.unverified_joins = [12345678];
  vectors.push({ type: "server.result", payload: p, expect: "ok", why: "degraded results carry their evidence", req: "MM-MSG-062" });
}

// ---------------------------------------------------------------- remaining types
vectors.push({ type: "session.close", payload: { reason: "done" }, expect: "ok", why: "normal close", req: "MM-WIRE-071" });
vectors.push({ type: "session.close", payload: { reason: "because" }, expect: "reject", why: "unregistered close reason", req: "MM-WIRE-071" });
vectors.push({ type: "session.alive", payload: { expires_in_ms: 300000 }, expect: "ok", why: "heartbeat event", req: "MM-WIRE-095" });
vectors.push({ type: "session.alive", payload: {}, expect: "reject", why: "alive must state remaining ttl", req: "MM-WIRE-095" });
vectors.push({
  type: "queue.state",
  payload: { entry_id: "e_1", party_key: "lobby:A", state: "queued", position: 5, eta_ms: 45000, identity_level: 1 },
  expect: "ok",
  why: "normal queue progress",
  req: "MM-QUEUE-030",
});
vectors.push({
  type: "queue.state",
  payload: { entry_id: "e_1", party_key: "lobby:A", state: "failed", identity_level: 1 },
  expect: "reject",
  why: "failed requires a reason",
  req: "MM-MSG-026",
});
vectors.push({
  type: "queue.state",
  payload: { entry_id: "e_1", party_key: "lobby:A", state: "failed", identity_level: 1, reason: "no_server" },
  expect: "ok",
  why: "failed with a reason",
  req: "MM-MSG-026",
});
vectors.push({
  type: "proposal.accept",
  payload: { proposal_id: "p_1", match_id: "m_1" },
  expect: "ok",
  why: "accept names both ids",
  req: "MM-MSG-035",
});
vectors.push({
  type: "proposal.accept",
  payload: { proposal_id: "p_1" },
  expect: "reject",
  why: "match_id is required to disambiguate",
  req: "MM-MSG-035",
});
vectors.push({
  type: "match.live",
  payload: { match_id: "m_1", joined: 10 },
  expect: "ok",
  why: "all joined",
  req: "MM-COMMIT-030",
});
vectors.push({
  type: "lease.release",
  payload: { match_id: "m_1", reason: "player_left" },
  expect: "ok",
  why: "player release before live",
  req: "MM-COMMIT-040",
});
vectors.push({
  type: "lease.release",
  payload: { match_id: "m_1", reason: "changed_my_mind" },
  expect: "ok",
  why: "unknown release reason degrades to player_left; the release itself still frees the lease (MM-VER-009)",
  req: "MM-MSG-046",
});
vectors.push({
  type: "match.expiring",
  payload: { match_id: "m_1", expires_in_ms: 12000 },
  expect: "ok",
  why: "optional ttl hint",
  req: "MM-MSG-062",
});
vectors.push({
  type: "match.expiring",
  payload: { match_id: "m_1" },
  expect: "reject",
  why: "expiring must state remaining time",
  req: "MM-MSG-062",
});
// ---------------------------------------------------------------- unknown tolerance
vectors.push({
  type: "queue.upsert",
  payload: { ...clone(base.queueUpsert), future_field: "ignored", nested: { x: 1 } },
  expect: "ok",
  why: "unknown fields must be ignored",
  req: "MM-VER-001",
});
{
  const p = clone(base.proposal);
  p.server.unknown_extra = 42;
  vectors.push({ type: "proposal", payload: p, expect: "ok", why: "unknown nested field ignored", req: "MM-MSG-006" });
}

// ---------------------------------------------------------------- run
let pass = 0;
const failures = [];
for (const v of vectors) {
  const errs = validate(v.type, v.payload);
  const actual = errs.length === 0 ? "ok" : "reject";
  if (actual === v.expect) {
    pass++;
  } else {
    failures.push({ ...v, errs });
  }
}

console.log(`vectors: ${vectors.length}`);
console.log(`pass:    ${pass}`);
console.log(`fail:    ${failures.length}`);
console.log("");

if (failures.length) {
  for (const f of failures) {
    console.log(`FAIL ${f.type} (expected ${f.expect}, got ${f.expect === "ok" ? "reject" : "ok"})`);
    console.log(`  why: ${f.why}`);
    console.log(`  req: ${f.req}`);
    for (const e of f.errs) console.log(`  err: ${e.path}: ${e.message}`);
    console.log("");
  }
  process.exit(1);
}

console.log("OK: all vectors behave as specified.");
