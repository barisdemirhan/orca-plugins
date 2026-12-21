// `orca plugin check` renders the panel once per scenario. No scenario seeds a bot token, so the
// worker never opens a network connection during the check.
import { defineCheck } from 'orca/testing'

const keyring = { 'secrets.protection': { status: 'os-keyring' } }

export default defineCheck({
  fresh: { results: keyring },
  agentPath: {
    results: {
      ...keyring,
      'workspace.list': {
        workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'main', project: 'demo', path: '/repos/demo', branch: 'main', hostId: 'local' }],
        truncated: false
      }
    },
    storage: {
      config: {
        serverUrl: 'https://chat.example.org',
        trigger: 'agent',
        workspaceId: 'ws-1',
        agent: 'codex',
        allowedChannels: ['123456789012345678'],
        dmAllowedUsers: ['223456789012345678'],
        onlyInThreads: false,
        allowedUsers: [],
        allowedRoles: ['323456789012345678'],
        blockedUsers: []
      }
    }
  },
  noKeyring: { results: { 'secrets.protection': { status: 'unavailable' } } }
})
