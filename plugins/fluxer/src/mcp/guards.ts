// Rules put around the existing tools: whom the agent may send something to in a DM, and that no
// agent tool touches an access confirmation the plugin sent to an owner.
import type { McpTool } from './server'

export type GuardContext = {
  /**
   * The channel to post in, for `user_id` (opening the DM) or `channel_id`. Throws when it is a DM
   * with someone the bot may not DM; `warning` says what the agent should know about the answer.
   */
  postTarget(to: { userId: string } | { channelId: string; refuseGroup?: boolean }): Promise<{ channelId: string; warning?: string }>
  /** True for an access confirmation message. */
  isProtected(messageId: string): Promise<boolean>
}

const PROTECTED_TOOLS = ['fluxer_edit', 'fluxer_delete', 'fluxer_react', 'fluxer_message_remove']
const ID = /^[0-9]{1,20}$/

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}

function guardPost(tool: McpTool, context: GuardContext): McpTool {
  const schema = tool.inputSchema as { properties: Record<string, unknown> }
  return {
    ...tool,
    description: `${tool.description} Give exactly one of channel_id and user_id: with user_id the bot opens the DM itself. A DM goes only to owners and people on the DM list, never to a blocked user.`,
    inputSchema: {
      ...schema,
      required: [],
      properties: {
        ...schema.properties,
        user_id: { type: 'string', pattern: '^[0-9]{1,20}$', description: 'DM this user (instead of channel_id)' }
      }
    },
    async call(args, signal, caller) {
      const { user_id: userId, ...rest } = args
      if (given(userId) === given(args.channel_id)) {
        throw new Error('Give exactly one of channel_id and user_id')
      }
      const id = given(userId) ? userId : args.channel_id
      // Not an id: the tool itself says so.
      if (typeof id !== 'string' || !ID.test(id)) {
        if (given(userId)) throw new Error('user_id must be a Fluxer id (digits)')
        return tool.call(rest, signal, caller)
      }
      const target = await context.postTarget(given(userId) ? { userId: id } : { channelId: id })
      const result = await tool.call({ ...rest, channel_id: target.channelId }, signal, caller)
      if (!target.warning) return result
      const sent = JSON.parse(result.text) as { warning?: string }
      const warning = [sent.warning, target.warning].filter(Boolean).join(' ')
      return { ...result, text: JSON.stringify({ ...sent, warning }, null, 2) }
    }
  }
}

export function guardTools(tools: McpTool[], context: GuardContext): McpTool[] {
  return tools.map((tool) => {
    if (tool.name === 'fluxer_post') return guardPost(tool, context)
    if (!PROTECTED_TOOLS.includes(tool.name)) return tool
    return {
      ...tool,
      async call(args, signal, caller) {
        if (typeof args.message_id === 'string' && (await context.isProtected(args.message_id))) {
          throw new Error('This is an access confirmation for an owner; agent tools cannot change it')
        }
        // New text in an old message, or a new reaction, reaches the other side like a new message.
        const delivers = tool.name === 'fluxer_edit' || (tool.name === 'fluxer_react' && args.remove !== true)
        if (delivers && typeof args.channel_id === 'string' && ID.test(args.channel_id)) {
          await context.postTarget({ channelId: args.channel_id, refuseGroup: true })
        }
        return tool.call(args, signal, caller)
      }
    }
  })
}
