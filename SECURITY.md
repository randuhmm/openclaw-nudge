# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.2.x | ✅ |
| 0.1.x | ❌ (rules files could reach any environment variable; upgrade) |

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Use GitHub's private vulnerability
reporting: **Security → Advisories → Report a vulnerability** on this repository.

Include a description and its impact, steps to reproduce, and the plugin and OpenClaw versions. We acknowledge
reports within **7 days** and aim to ship a fix within **30 days** for confirmed issues.

## Scope

In scope:
- A rules file reaching environment variables, hosts or agents beyond what the plugin config allows
  (`NUDGE_*` / `allowedEnv`, `allowedHosts`, the rule's `agentId`)
- Nudges sent beyond a rule's window or limits without `force`, or duplicate sends
- Text from a check service or the operator API changing the prompt beyond the `{reason}` slot
- The operator API (`/nudge/*`) answering without the gateway's authentication
- Path traversal through `rulesPath` or the state directory

Out of scope:
- What the agent says or does in its turn (that's the agent's prompt, tools and OpenClaw's own policies; use an
  ACL plugin such as openclaw-agent-acl to limit its tools)
- Anyone who can already edit the plugin config or the gateway's environment
- Dependency advisories: run `npm audit` and open an ordinary issue
