# ACP process reuse for Issue #98

Research date: 2026-12-18. Scope: [Issue #98](https://github.com/alint-dev/alint/issues/98), SDK 2.4.0 locked by this repository, and released `@agentclientprotocol/codex-acp` 2.16.1. Findings distinguish protocol session isolation from process isolation.

## Recommendation

Use a bounded pool of **exclusive initialized connections per gateway/model**. Lease one connection for the entire completion turn, including an outstanding OpenAI tool-result continuation. Create a fresh ACP session for each independent completion; retain that session only for its required-tool retry and continuation. Initialize once when creating a connection. Return a healthy connection only after the prompt has ended, the request MCP bridge has closed, and supported remote session cleanup has completed. Discard connections on cancellation, transport failure, initialization failure, or uncertain cleanup.

This is an implementation recommendation: ACP supports several independent sessions on one agent, and the SDK routes updates by session ID, so multiplexing is possible. Exclusive leases keep a connection failure or forced process termination confined to one request and avoid relying on every supported agent's concurrent-session behavior. A pool should queue when its configured capacity is reached; process creation, initialization, and disposal must count toward capacity. [Protocol session contexts](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/session-setup.mdx#L6-L8), [SDK session routing](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/v1/acp.ts#L1803-L1847).

## Connection and session lifetimes

- SDK 2.4.0's root and `/unstable` exports use **protocol v1**. Experimental v2 has separate exports; current v2 documentation must not determine this implementation's semantics. [Package exports](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/package.json#L32-L56).
- `ClientApp.connectWith` closes its connection when the callback settles. Pooling only the process or raw stream while retaining the existing per-turn `connectWith` boundary is insufficient. Use one persistent `ClientApp.connect` handle and its `agent` context per pooled member, or keep a single callback alive for that member's whole lifetime. [Connect methods](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/v1/acp.ts#L2252-L2279), [client connection context](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/v1/acp.ts#L299-L309).
- Initialization precedes session creation. Store the initialization response with the pooled connection, including cleanup capabilities. Each fresh `session/new` supplies its own cwd and MCP servers and receives a unique session ID. [Initialization](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/initialization.mdx#L24-L29), [session creation](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/session-setup.mdx#L47-L80).
- `withSession` calls `ActiveSession.dispose()` in its `finally`. **That only removes client update routing; it does not close the remote session.** Healthy reuse therefore needs explicit remote cleanup or a bounded retirement policy. Call `session/close` only when `agentCapabilities.sessionCapabilities.close` was advertised. Without that capability, disposing the process is the conservative resource-cleanup choice; bounded reuse with periodic retirement is a separate policy with weaker immediate cleanup guarantees. [SDK helper](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/v1/acp.ts#L848-L871), [dispose contract](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/v1/acp.ts#L1008-L1019), [capability and close semantics](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/session-setup.mdx#L270-L329).

## Released Codex ACP evidence

The issue's TypeScript wrapper is `agentclientprotocol/codex-acp`, which launches Codex app-server; it must not be confused with the archived `zed-industries/codex-acp` Rust implementation. npm's 2.16.1 manifest identifies commit `39db6945183e308712631e1f2ecec94f2ce4139c`. [Published package metadata](https://registry.npmjs.org/@agentclientprotocol/codex-acp/2.16.1).

This release advertises `close: {}` in its v1 initialization response, and its v1 router handles `session/close`. Close cancels session requests, interrupts its active turn, awaits the active prompt, calls the underlying client close, then removes session records, MCP startup state, prompt tracking, and turn queues. Consequently, capability-aware close permits reuse for this released target. [Initialization](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpServer.ts#L988-L1026), [v1 router](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/AcpAgentRouter.ts#L208-L219), [close implementation](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpServer.ts#L2748-L2829).

The lower-level close stops background terminals, unsubscribes the thread, and clears handlers/subagent tracking. Its source explicitly warns that unsubscribe only detaches and Codex can retain the runtime and processes until a later unload. **A successful ACP close does not prove immediate reclamation of every underlying Codex resource.** Periodic process retirement can bound lifetime accumulation if needed, but the appropriate threshold needs measurement. [Underlying close](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpClient.ts#L1213-L1235).

## Request tools and isolation limits

Codex creates a new thread with configuration derived from the new session's cwd and MCP list. It records the requested MCP list in the corresponding session state. Its config builder combines requested MCP servers with configured local servers and can skip conflicting names; fresh sessions isolate the gateway's request payload but do not remove agent-global configuration, authentication, caches, persistent history, or configured MCP tools. [Thread creation](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpClient.ts#L1087-L1105), [per-session MCP state](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpServer.ts#L1586-L1608), [MCP config merge](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpClient.ts#L1392-L1436).

Keep each alint `ToolBridge`, its URL/token, pending call IDs, compatibility extensions, and continuation validation on the completion turn. Reusing an ACP session for unrelated completions would retain conversation and tool configuration. Returning a lease when an OpenAI response says `tool_calls` would be premature: the ACP prompt is still waiting for that bridge's result. Closing/removing the old authenticated bridge prevents subsequent requests from using it; this is a gateway ownership guarantee, not proof of zero server-global state leakage.

## Failure and shutdown behavior

`session/cancel` is a notification. Sending it does not acknowledge that work stopped: the protocol requires the agent to finish pending updates and return the original prompt response with `cancelled`; updates may arrive before that response. Either await this boundary and cleanup under a deadline, or discard the member rather than release it. [Cancellation contract](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/prompt-turn.mdx#L634-L665).

SDK connection closure rejects pending requests and aborts inbound handlers. EOF or receive errors close the connection; its `signal`/`closed` handle must evict idle as well as busy members. Closing the SDK handle is distinct from reaping the child process. Gateway shutdown must reject queued leases, cancel active turns, close all pooled handles, end stdin, and await process disposal. Do not replay an interrupted prompt automatically: it may already have invoked tools. [SDK close and EOF](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/core/jsonrpc.ts#L990-L1009), [receive lifecycle](https://github.com/agentclientprotocol/typescript-sdk/blob/8d953276e54f8fd60108d6ffca3aefc4c83644a4/src/core/jsonrpc.ts#L1047-L1075), [stdio shutdown](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/transports.mdx#L16-L38).

## Verification implications

Prove fewer command spawns and one initialize per retained member, distinct session IDs and MCP bridges across independent turns, bounded concurrency including initializing/disposing members, a lease held across a tool continuation, removal on cancel/EOF/cleanup failure, and shutdown while a lease is queued or initialization is pending. Count session-close calls separately from local helper disposal. Use a real released wrapper handshake to check advertised capability; synthetic agents cannot establish compatibility or actual network-download savings. Process count improvement does not establish a specific byte reduction or absence of retained app-server runtimes.

## Descendant-process teardown caveat

`tinyexec` 1.3.1's `kill()` delegates directly to Node's `ChildProcess.kill()`. It does not traverse the process tree. Node documents that killing a parent does not terminate its children on Linux. Awaiting the ACP wrapper's `close` therefore does not establish that its Codex app-server descendants have exited. [tinyexec implementation](https://github.com/tinylibs/tinyexec/blob/57073a32480379dfe3cb50e4ea589e6f714f0eeb/src/main.ts#L173-L175), [Node kill contract](https://nodejs.org/api/child_process.html#subprocesskillsignal).

Released TS Codex ACP handles its stdin `close` by asking its app-server supervisor to shut down. The supervisor first ends app-server stdin, waits two seconds, sends SIGTERM, then waits five more seconds before destroying its pipe ends and considering that child gone. Its source deliberately avoids SIGKILL because the bundled `codex.js` shim cannot forward it to the native executable. The ACP entrypoint's examined shutdown hook is stdin closure, so immediately signalling the ACP wrapper can bypass this supervised path. [ACP stdin hook](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/index.ts#L78-L84), [supervisor timing and rationale](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/app-server-recovery/CodexAppServerSupervisor.ts#L67-L89), [shutdown sequence](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/app-server-recovery/CodexAppServerSupervisor.ts#L352-L376), [pipe disposal](https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/app-server-recovery/CodexAppServerSupervisor.ts#L236-L250).

The package depends on `@openai/codex ^0.178.0`; the inspected native implementation is the tagged 0.178.0 source. Its stdio EOF emits `ConnectionClosed`, and closing the stdio connection ends the single-client app-server loop. Unix EOF also arms a 45-second process-exit watchdog. On supported non-Windows Node versions, `codex.js` replaces itself with the native binary using `execve`; otherwise it spawns the native binary with inherited pipes and forwards catchable signals. Abrupt ACP-wrapper death should consequently close the app-server input pipe and initiate shutdown in this chain, assuming no other process holds that pipe open. This is eventual cleanup evidence, not evidence that descendants are gone when the direct wrapper closes, nor an unconditional cross-platform deadline. [Published dependency](https://registry.npmjs.org/@agentclientprotocol/codex-acp/2.16.1), [native EOF](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/app-server-transport/src/transport/stdio.rs#L181-L189), [Unix watchdog](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/app-server-transport/src/transport/stdio.rs#L223-L235), [stdio connection shutdown](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/app-server/src/lib.rs#L1223-L1246), [shim execution and signal forwarding](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-cli/bin/codex.js#L236-L280).

Minimal teardown recommendation: end ACP stdin first and allow a bounded graceful interval before escalation. To cover forced termination of the tested wrapper chain, launch POSIX command members in a dedicated process group and terminate that group; on Windows, use a tree-aware termination mechanism such as `taskkill /T /F` while the root PID is still available. Keep cleanup observation separate from direct-child `close`; exercise a fixture whose grandchild ignores EOF and termination, and verify recorded descendant PIDs after cleanup. Node's `detached` creates a separate process group/session on non-Windows; Windows uses different semantics, and Microsoft documents `/T` as including the specified process's children. [Node detached contract](https://nodejs.org/api/child_process.html#optionsdetached), [Windows taskkill](https://learn.microsoft.com/windows-server/administration/windows-commands/taskkill).

Process-group and enumerated-tree cleanup still cannot establish a universal zero-descendant guarantee for arbitrary agents that deliberately detach children or race tree enumeration. Strict containment across such behavior requires an OS lifetime boundary, such as a Windows Job Object or a Linux cgroup, with migration/breakaway restricted, and separate platform verification. [Windows Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects), [Linux cgroup v2 kill](https://docs.kernel.org/6.19/admin-guide/cgroup-v2.html). Do not describe direct-child termination, EOF cooperation, or process-group cleanup as that stronger guarantee.

## Spike verdict and deterministic evaluation

Verdict: GO with design A, an exclusive initialized-connection pool per gateway/model.
Design B can route session updates, but multiplexing couples concurrent turns to one process's
failure and cancellation. The pool keeps that failure boundary at one turn per process.

Command models default to four slots, with `maxConnections` available for embedding callers.
Initialization and disposal count against capacity. Each independent turn creates a fresh session.
Tool continuations retain their lease. Clean completion removes the bridge, closes the remote
session, then releases the lease. Reuse requires the advertised close capability. Every process
also retires after 32 sessions, a conservative lifetime bound rather than a measured optimum.

The regression fixture runs actual subprocesses and the installed ACP SDK, without model access.
It records spawn PIDs, initialization, session IDs, close calls, exits, and a 40 ms startup delay.
Concurrent waves use file gates so all three requests occupy separate slots before completion.
The baseline ran against unchanged production code before the fix and failed both reuse assertions.

| Six-request workload | Baseline spawns | Pooled spawns | Injected startup budget before → after |
| --- | ---: | ---: | ---: |
| Sequential | 6 | 1 | 240 ms → 40 ms |
| Two waves of three | 6 | 3 | 240 ms → 120 ms |

Each retained member initializes once. All six independent requests have distinct sessions.
Shutdown checks recorded PIDs directly, including a stubborn descendant in the POSIX test.
The suite also covers crash/error recovery, idle exit, HTTP/stream abort, expired continuations,
queued cancellation, initialization failure, missing commands, late transport acquisition,
unsupported or unresponsive remote close, and retirement after 32 sessions. Tool tests use the
real HTTP MCP bridge, distinct tool lists and URLs, and deliberately stale updates and permissions.

Validation on macOS:

- `pnpm --filter @alint-js/model-adapter-acp test`: 39 passed, one optional real-agent test skipped.
- `pnpm test --run`: 1,387 passed, one optional real-agent test skipped, across 125 files.
- `pnpm typecheck`: passed.
- `pnpm lint`: passed.
- Workspace package builds: passed before the final tests.

For the full suite, `TMPDIR=/private/tmp/work-pulse-32/test-tmp` avoids macOS symlink differences.
`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false` disables signing only
for Git repositories created by tests. No test configuration change is committed.

The real Codex test remains optional and was not run. This spike measures spawn reduction and
synthetic startup cost, not actual download bytes or model latency. Windows tree termination is
implemented but not executed here. The process-group caveat above still applies to agents that
intentionally detach descendants.
