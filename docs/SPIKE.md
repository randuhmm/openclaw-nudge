# Spike: OpenClaw 2026.11.1 (2026-12-16)

These were checked in a throwaway gateway: a copy of a real OpenClaw state with its MCP servers removed, a built
tarball of this plugin installed, and the copy deleted afterwards. They are the assumptions the plugin is built on.

| Question | Answer |
|---|---|
| Can a plugin service run a turn in a named, existing session? | Yes. `api.runtime.subagent.run({sessionKey, message, deliver: false})` works from the HTTP route and from the scheduler's timer; nothing is delivered. |
| How is the reply read? | `waitForRun({runId, timeoutMs})` returns `status` (`ok`/`error`/`timeout`/`pending`) and `terminalReply` `{disposition: "visible", text}` / `"silent"` / `"empty"`. The plugin falls back to `getSessionMessages` when there's no snapshot. |
| Does the person's next message continue that session? | Yes. A chat completion with `x-openclaw-session-key` set to the same key, asked "what did you just say?", quoted the nudge reply. |
| What key does the OpenAI `user` field give? | `agent:<agentId>:openai-user:<user>`. So a relay sending `user: tg-dm-<id>` needs no change. |
| Which hook sees a person's turn? | `before_agent_run` and `agent_end` never fired for a non-bundled plugin: they need `plugins.entries.<id>.hooks.allowConversationAccess: true`. `model_call_started` needs no grant and carries `sessionKey`, `runId`, `trigger` and `jobId`; `trigger` was undefined for API turns. |
| Plugin instances | `register()` ran three times, and the hook was bound to a different module instance than the service and the route. State shared through module scope was invisible to the hook, so it lives on `globalThis` (`Symbol.for('@randuhmm/openclaw-nudge')`). |
| Startup | `activation.onStartup: true` is required: without an activation trigger the gateway never imports the plugin (openclaw-agent-acl 1.0.3 found this the hard way). |
| Installing a build | Installing from a directory path failed ("Plugin artifact has no valid plugin manifest"); installing an `npm pack` tarball works. Git and local-archive installs both ask for `--force --accept-capabilities`. |
