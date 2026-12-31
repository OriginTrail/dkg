#!/usr/bin/env bash
# Join an allowlisted devnet member through the signed request flow. A local
# context-graph/create on the member would make it its own curator and hide
# failures in the curator-to-member path.

_devnet_member_agent_token() {
  local node="$1"
  AGENT_KEYSTORE="$DEVNET_DIR/node${node}/agent-keystore.json" node -e '
    const fs = require("fs");
    try {
      const records = Object.values(JSON.parse(fs.readFileSync(process.env.AGENT_KEYSTORE, "utf8")));
      process.stdout.write(records.find((record) => typeof record?.authToken === "string")?.authToken ?? "");
    } catch { process.stdout.write(""); }
  '
}

_devnet_member_api() {
  local node="$1" method="$2" path="$3" data="${4:-}" token
  token=$(_devnet_member_agent_token "$node")
  [ -n "$token" ] || return 1
  local -a args=(-sS --max-time 60 -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -n "$data" ] && args+=(--data "$data")
  curl "${args[@]}" "http://127.0.0.1:$(node_port "$node")$path"
}

# Dial the curator from the member until the member's node has verified it. Just
# after a start, or under load, that can take a dozen tries, about a minute. The
# last answer is in DEVNET_CONNECT_ANSWER, for the caller's message.
devnet_connect_member_to_curator() {
  local member="$1" curator="$2" curator_addr body i
  DEVNET_CONNECT_ANSWER="node $curator has no multiaddr file"
  curator_addr=$(cat "$DEVNET_DIR/node${curator}/multiaddr") || return 1
  [ -n "$curator_addr" ] || return 1
  body=$(CURATOR_ADDR="$curator_addr" node -e 'console.log(JSON.stringify({multiaddr:process.env.CURATOR_ADDR}))') || return 1
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    [ "$i" -eq 1 ] || sleep 5
    DEVNET_CONNECT_ANSWER=$(_devnet_member_api "$member" POST /api/connect "$body" 2>&1) \
      || { DEVNET_CONNECT_ANSWER="no answer from node $member: ${DEVNET_CONNECT_ANSWER:-no agent token}"; continue; }
    [ "$(devnet_json_field "$DEVNET_CONNECT_ANSWER" '.connected')" = "true" ] && return 0
  done
  return 1
}

# Mint one signed delegation independently of delivery attempts. A transport
# retry must resend the same delegation, not create a new one.
devnet_signed_curated_join_body() {
  local member="$1" curator_peer="$2" cg_id="$3" agent_name="$4"
  local encoded signed
  encoded=$(CG_ID="$cg_id" node -e 'console.log(encodeURIComponent(process.env.CG_ID))') || return 1
  signed=$(_devnet_member_api "$member" POST "/api/context-graph/${encoded}/sign-join" '{}') || return 1
  SIGNED_JOIN="$signed" CURATOR_PEER="$curator_peer" AGENT_NAME="$agent_name" node -e '
    const signed = JSON.parse(process.env.SIGNED_JOIN);
    if (signed.ok !== true || !signed.delegation) process.exit(1);
    console.log(JSON.stringify({delegation:signed.delegation, curatorPeerId:process.env.CURATOR_PEER, agentName:process.env.AGENT_NAME}));
  '
}

# Delivery is retryable, with the signed body supplied by the caller.
devnet_request_curated_join() {
  local member="$1" cg_id="$2" body="$3" encoded
  encoded=$(CG_ID="$cg_id" node -e 'console.log(encodeURIComponent(process.env.CG_ID))') || return 1
  _devnet_member_api "$member" POST "/api/context-graph/${encoded}/request-join" "$body"
}

devnet_approve_curated_join() {
  local curator="$1" cg_id="$2" member_agent="$3" encoded body
  encoded=$(CG_ID="$cg_id" node -e 'console.log(encodeURIComponent(process.env.CG_ID))') || return 1
  body=$(MEMBER_AGENT="$member_agent" node -e 'console.log(JSON.stringify({agentAddress:process.env.MEMBER_AGENT}))') || return 1
  api_call "$curator" POST "/api/context-graph/${encoded}/approve-join" "$body"
}

# A "pending" answer from request-join can mean that the member's direct send
# did not complete and its outbox queued the request. The outbox resends it
# 5 s, 15 s, 30 s and 60 s apart, so wait until the curator holds the request
# before approving it.
devnet_wait_curated_join_pending() {
  local curator="$1" cg_id="$2" member_agent="$3" timeout_s="${4:-120}" encoded requests start
  encoded=$(CG_ID="$cg_id" node -e 'console.log(encodeURIComponent(process.env.CG_ID))') || return 1
  start=$(date +%s)
  while :; do
    requests=$(api_call "$curator" GET "/api/context-graph/${encoded}/join-requests" 2>/dev/null) || requests=''
    if MEMBER_AGENT="$member_agent" REQUESTS="$requests" node -e '
      try {
        const j=JSON.parse(process.env.REQUESTS);
        process.exit(Array.isArray(j.requests) && j.requests.some((r)=>
          typeof r?.agentAddress === "string" && r.agentAddress.toLowerCase() === process.env.MEMBER_AGENT.toLowerCase()) ? 0 : 1);
      } catch { process.exit(1); }
    '; then return 0; fi
    [ $(( $(date +%s) - start )) -lt "$timeout_s" ] || return 1
    sleep 2
  done
}

devnet_wait_curated_member_ready() {
  local member="$1" cg_id="$2" member_agent="$3" encoded participants i
  encoded=$(CG_ID="$cg_id" node -e 'console.log(encodeURIComponent(process.env.CG_ID))') || return 1
  # Approval notification is asynchronous: wait for the member's local
  # allowlist before using its write access to the curator graph.
  for i in $(seq 1 60); do
    participants=$(_devnet_member_api "$member" GET "/api/context-graph/${encoded}/participants") || participants=''
    if MEMBER_AGENT="$member_agent" PARTICIPANTS="$participants" node -e '
      try {
        const j=JSON.parse(process.env.PARTICIPANTS);
        process.exit(Array.isArray(j.allowedAgents) && j.allowedAgents.some((a)=>
          typeof a === "string" && a.toLowerCase() === process.env.MEMBER_AGENT.toLowerCase()) ? 0 : 1);
      } catch { process.exit(1); }
    '; then return 0; fi
    [ "$i" -eq 60 ] || sleep 2
  done
  return 1
}

devnet_join_curated_member() {
  local member="$1" curator="$2" cg_id="$3" member_agent="$4"
  local curator_peer body response status delivered subscribed i
  curator_peer=$(api_call "$curator" GET /api/agent/identity | devnet_json_field_stdin '.peerId') || return 1
  [ -n "$curator_peer" ] || return 1
  devnet_connect_member_to_curator "$member" "$curator" || return 1
  body=$(devnet_signed_curated_join_body "$member" "$curator_peer" "$cg_id" devnet-member) || return 1
  status=""
  delivered=""
  for i in 1 2 3 4; do
    response=$(devnet_request_curated_join "$member" "$cg_id" "$body") || return 1
    status=$(devnet_json_field "$response" '.status') || return 1
    delivered=$(devnet_json_field "$response" '.delivered') || return 1
    if { [ "$status" = "approved" ] || [ "$status" = "already-member" ]; } \
      && { [ "$delivered" = "1" ] || [ "$delivered" = "local" ]; }; then break; fi
    sleep 20
  done
  { [ "$status" = "approved" ] || [ "$status" = "already-member" ]; } || return 1
  { [ "$delivered" = "1" ] || [ "$delivered" = "local" ]; } || return 1
  devnet_wait_curated_member_ready "$member" "$cg_id" "$member_agent" || return 1
  response=$(_devnet_member_api "$member" POST /api/subscribe "$(CG_ID="$cg_id" node -e 'console.log(JSON.stringify({contextGraphId:process.env.CG_ID,includeSharedMemory:true}))')") || return 1
  subscribed=$(devnet_json_field "$response" '.subscribed') || return 1
  [ "$subscribed" = "$cg_id" ]
}

devnet_json_field_stdin() {
  local field="$1"
  node -e '
    let data=""; process.stdin.on("data",c=>data+=c);
    process.stdin.on("end",()=>{try{let v=JSON.parse(data);for(const key of process.argv[1].split(".").filter(Boolean))v=v?.[key];console.log(v??"")}catch{process.exit(1)}})
  ' "$field"
}
