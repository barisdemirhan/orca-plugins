# Upstream issue draft: chat connections for plugins

> Draft only. Do not open it without approval.

## Title

Plugins: let a chat plugin wake a bot in place and receive its reply (`contributes.connections` or a `bot.deliver` host API), and event-triggered `automation.create`

## Problem

A trusted-worker plugin can bridge a chat service such as Fluxer, Discord or Matrix: it keeps the gateway connection, filters messages and exposes MCP tools for reading and posting. The plugin cannot do the two things a Slack-style integration needs most:

1. **Wake an Orca bot with a chat message.** The only routes are:
   - `webhook.call` to an automation URL: needs an Orca Cloud session and keeps every request body (message text and author) in the cloud for 7 days, even though the plugin and the bot run on the same computer.
   - `agent.launch`: starts a plain agent in a workspace. It has no bot memory or bot instructions, and there is no conversation to continue.
2. **Get the bot's answer back.** Orca has no event that carries a bot's reply, so the plugin cannot post it back to the chat thread. Today the plugin tells the agent in its prompt to call the plugin's own MCP tool (`fluxer_post`), and only learns that it was done because the tool was called. There is also no way to show a "typing" or "done" reaction from the conversation state.

## Proposal

Either of these would close the gap; the first is the more general one.

### A. `contributes.connections` (already a reserved key)

A connection provider declared as data:

```jsonc
"contributes": {
  "connections": [
    {
      "id": "fluxer",
      "title": "Fluxer",
      "conversation": { "threads": true, "reactions": true }
    }
  ]
}
```

- The worker calls `orca.host.call('connection.inbound', { connection: 'fluxer', conversationId, messageId, author, text, attachments })`. Orca routes it to the bot the user bound to this connection (Settings → Bots → Connections), locally, without the cloud.
- Orca emits `connection.outbound` to the worker with `{ conversationId, replyTo, text, files }` when the bot answers, and `connection.state` with `working | done | failed` so the plugin can set reactions or typing.
- The binding (which bot, which channels) lives in Orca's settings, not in each plugin's panel.

### B. Narrower host API

- `bot.deliver { botId, conversationKey, text, meta }`: delivers a message to a bot's conversation identified by a plugin-chosen key, so follow-ups in the same chat thread continue the same bot conversation. Needs a new capability, for example `bot:deliver`.
- Event `bot.reply { botId, conversationKey, text, files }` for the plugin's subscribed conversations.
- `bot.list` so the panel can offer a bot picker.

### C. Event-triggered `automation.create`

`automation.create` (behind `automation:write`) accepts schedules today. Let it accept a plugin event trigger:

```jsonc
{ "trigger": { "kind": "plugin.event", "event": "fluxer.message" }, "botId": "…", "instructions": "…" }
```

The plugin fires it with `orca.host.call('automation.fire', { event: 'fluxer.message', payload })`. This gives the webhook route's behaviour (a bot run with the bot's memory) without the cloud round trip, and reuses the automation UI for history and failures.

## Also needed

- **Plugin MCP servers for bot runs.** Bot chats and bot automations receive `contributes.mcpServers` only when the user turns on the bot's "host MCP servers" switch (`bot.hostMcpServers`, off by default, `session-mcp-launch.ts`). Settings → MCP servers has no bot target. A plugin that ships a chat connection should be able to ask, at install, for its own MCP server to be offered to bots, so the user approves it once in the install review instead of per bot.
- **Loopback MCP auth.** A plugin that serves MCP on 127.0.0.1 must run a whole OAuth server (dynamic registration, PKCE, a pairing code) so other local processes cannot use it. A host-issued per-launch token, for example an `{{orca.mcpToken}}` header placeholder in `contributes.mcpServers`, would remove that.
- **Port choice.** `contributes.mcpServers[].url` is a fixed string, so the plugin needs a fixed port. A `{{port}}` placeholder the worker fills at start would avoid clashes.
- **Plugin panels for a remote Orca server.** The desktop app shows the panels of its own plugins only, so a plugin installed on a paired windowless server (`orca serve`) has no settings UI at all. Source (Orca `v1.4.299-737-g3accd02226a`):
  - `src/main/runtime/rpc/methods/plugins/plugin-view.ts:18` throws "Showing plugin panels is only available in the Orca desktop app" when the runtime has no desktop view, so `orca plugin open` against a server fails.
  - `src/preload/api/plugins/plugins-bridge.ts:29` lists plugins with the local `plugins:list` IPC call, and `src/main/ipc/plugins/plugins.ts:70` answers it from the desktop's own `PluginService`. The renderer never asks the connected environment, so its plugins, panels and status bar items do not appear.
  - `orca plugin dev request` can call a worker handler, but only for development plugins. `plugins.invokeCommand` exists as an RPC method but has no CLI command, and `contributes.settings` values are written only over desktop IPC.

  Wanted, any one of these: render a remote plugin's `components` panel through the environment connection (its `plugin.request` already goes to the worker); or an `orca plugin request <plugin-key> <name> --data-stdin` command for installed plugins, reading input from stdin so secrets never land in argv; or a CLI for `contributes.settings` with a secret field type that reads stdin. Fluxer works around it with a loopback `POST /setup` endpoint authorized by a short-lived, single-use code that `POST /setup/code` on loopback writes to a 0600 file in the plugin's data folder, read by the setup command locally or over `ssh … cat` (see README, "Güvenlik").
- **MCP sign-in for a server without a browser.** For an environment target the sign-in dialog uses paste mode, but the browser opens the plugin's `http://127.0.0.1:<port>/oauth/authorize` on the desktop machine, where nothing listens. Fluxer adds an `oauth.approve` setup action that turns the copied address into the return address. A host-issued token for plugin MCP servers (above) would make this step unnecessary.

## Current workaround (orca-plugins/fluxer)

- Trigger: `webhook.call` by default (needs Orca Cloud, bodies kept 7 days), or `agent.launch` without the cloud.
- Reply: the prompt tells the agent to answer with `fluxer_post` in the same thread; the plugin marks the message ✅ when that happens. On the `agent.launch` route it also uses `agent.status.changed` to mark ✅ or ⚠️.
- MCP: a loopback HTTP server on port 39271 with its own OAuth and pairing code.
- Setup on a remote server: `POST http://127.0.0.1:39271/setup` with a setup code that `POST /setup/code` writes to `~/.orca/fluxer/setup-code` (mode 0600; never in the reply, never logged); secrets go in the request body read from stdin, and only into plugin secrets.
