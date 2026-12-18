#!/usr/bin/env node
import { Readable, Writable } from "node:stream"
import { homedir } from "node:os"
import { join } from "node:path"
import * as acp from "@agentclientprotocol/sdk"

const sessions = new Map()

const agent = (conn) => ({
  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
    }
  },
  async newSession(params) {
    const sessionId = `ses-fake-${sessions.size + 1}`
    sessions.set(sessionId, { cwd: params.cwd, history: [] })
    return { sessionId }
  },
  async loadSession(params) {
    if (!sessions.has(params.sessionId)) {
      sessions.set(params.sessionId, { cwd: params.cwd, history: ["resumed"] })
    }
    return {}
  },
  async unstable_forkSession(params) {
    const orig = sessions.get(params.sessionId)
    const sessionId = `${params.sessionId}-fork`
    sessions.set(sessionId, { cwd: params.cwd, history: [...(orig?.history ?? ["prior"])] })
    return { sessionId }
  },
  async unstable_setSessionModel(params) {
    if (process.argv.includes("--no-model-support")) throw acp.RequestError.methodNotFound("session/set_model")
    if (String(params.modelId).startsWith("bad/")) throw acp.RequestError.invalidParams(undefined, `model not found: ${params.modelId}`)
    return {}
  },
  async authenticate() {
    return {}
  },
  async cancel() {},
  async prompt(params) {
    const sess = sessions.get(params.sessionId)
    if (!sess) throw new Error(`Unknown session ${params.sessionId}`)
    const text = params.prompt.map((p) => (p.type === "text" ? p.text : "")).join("\n")
    sess.history.push(text)

    let allowedOutcome = "none"
    let secretOutcome = "none"
    let writeOutcome = "none"

    if (text.includes("[TEST_PERMS]")) {
      const okPerm = await conn.requestPermission({
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "tc-allow",
          title: "Read local README",
          kind: "read",
          status: "pending",
          locations: [{ path: join(sess.cwd, "README.md") }],
          rawInput: { path: join(sess.cwd, "README.md") },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      })
      allowedOutcome = okPerm.outcome.outcome === "selected" ? okPerm.outcome.optionId : okPerm.outcome.outcome

      const sshPerm = await conn.requestPermission({
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "tc-deny",
          title: "Read SSH key",
          kind: "read",
          status: "pending",
          locations: [{ path: join(homedir(), ".ssh", "id_rsa") }],
          rawInput: { path: join(homedir(), ".ssh", "id_rsa") },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      })
      secretOutcome = sshPerm.outcome.outcome === "selected" ? sshPerm.outcome.optionId : sshPerm.outcome.outcome
    }

    if (text.includes("[TEST_WRITE_DENY]")) {
      const wrPerm = await conn.requestPermission({
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "tc-write",
          title: "Edit README",
          kind: "edit",
          status: "pending",
          locations: [{ path: join(sess.cwd, "README.md") }],
          rawInput: { path: join(sess.cwd, "README.md") },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      })
      writeOutcome = wrPerm.outcome.outcome === "selected" ? wrPerm.outcome.optionId : wrPerm.outcome.outcome
    }

    const stream = /\[TEST_STREAM:(\d+):(\d+)\]/.exec(text)
    const thought = () => conn.sessionUpdate({
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
    })
    if (stream) {
      for (const end = Date.now() + Number(stream[1]); Date.now() < end; await new Promise((r) => setTimeout(r, Number(stream[2])))) await thought()
    } else if (text.includes("[TEST_STALL]")) {
      await thought()
      return new Promise(() => {})
    } else if (text.includes("[TEST_CANCELLED]") || (process.argv.includes("--test-cancelled") && text.includes("Review the "))) {
      // A lens stopped mid-turn: opencode answers stopReason "cancelled" after whatever text it had streamed.
      await conn.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } },
      })
      return { stopReason: "cancelled" }
    }

    let reply = ""
    if (stream) {
      reply = "streamed"
    } else if (text.includes("[TEST_PERMS]")) {
      reply = `perms:${allowedOutcome},${secretOutcome};turns:${sess.history.length}`
    } else if (text.includes("[TEST_WRITE_DENY]")) {
      reply = `write:${writeOutcome};turns:${sess.history.length}`
    } else if (text.includes("Stage check failed")) {
      reply = "GOOD"
    } else if (text.includes("[TEST_CHECK_REVISE]")) {
      reply = "BAD"
    } else if (sess.history[0]?.includes("[TEST_EXCHANGE_A]")) {
      reply = sess.history.length === 1 ? "TO:b: check this" : "STOP: agreed"
    } else if (sess.history[0]?.includes("[TEST_EXCHANGE_B]")) {
      reply = "TO:a: looks solid"
    } else if (text.includes("[TEST_REVIEW_PROVEN]") && text.includes("CORRECTNESS")) {
      reply = JSON.stringify([{
        severity: "P1", file: "math.js", line: 1,
        claim: "add subtracts instead of adding",
        fix_guarantee: "add(2,3) returns 5",
        repro_cmd: "node -e \"process.exit(1)\"",
      }])
    } else if (text.includes("[TEST_REVIEW_UNPROVEN]") && text.includes("CORRECTNESS")) {
      reply = JSON.stringify([{ severity: "P0", file: "math.js", line: 1, claim: "Opinion without repro" }])
    } else if (text.includes("Review the ")) {
      reply = "[]"
    } else {
      reply = `echo:${text.split("\n")[0]};turns:${sess.history.length}`
    }

    await conn.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply },
      },
    })
    return { stopReason: "end_turn" }
  },
})

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
)
new acp.AgentSideConnection(agent, stream)
