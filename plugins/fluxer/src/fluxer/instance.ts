// Finds a Fluxer instance's API and gateway from its `/.well-known/fluxer` document.

export const DEFAULT_SERVER_URL = 'https://fluxer.com'
export const DISCOVERY_PATH = '/.well-known/fluxer'

export type InstanceEndpoints = {
  /** API origin without the version, e.g. `https://fluxer.com/api`. */
  api: string
  /** Gateway base, e.g. `wss://gateway.fluxer.com`. */
  gateway: string
  /** The web app, where `/oauth2/authorize` adds a bot to a server; absent: the server address. */
  webapp?: string
  /** Where invite codes open, e.g. `https://fluxer.example/invite`. */
  invite?: string
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? value.replace(/\/+$/, '') : undefined
  } catch {
    return undefined
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** The server address as `https://host[:port][/path]`, or null when it is not an http(s) URL. */
export function normalizeServerUrl(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed === '') {
    return null
  }
  let url: URL
  try {
    url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null
  }
  if (url.username !== '' || url.password !== '') {
    return null
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

export function normalizeApiOrigin(api: string): string {
  return api.trim().replace(/\/+$/, '').replace(/\/v\d+$/i, '')
}

export function parseDiscovery(raw: unknown): InstanceEndpoints {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Instance discovery is not an object')
  }
  const endpoints = (raw as { endpoints?: unknown }).endpoints
  if (typeof endpoints !== 'object' || endpoints === null) {
    throw new Error('Instance discovery has no endpoints')
  }
  const record = endpoints as Record<string, unknown>
  const api = [record.api_public, record.api].find(
    (value): value is string => typeof value === 'string' && value !== ''
  )
  const gateway = record.gateway
  if (api === undefined || typeof gateway !== 'string' || gateway === '') {
    throw new Error('Instance discovery lacks api or gateway')
  }
  const gatewayUrl = new URL(gateway)
  if (gatewayUrl.protocol !== 'wss:' && gatewayUrl.protocol !== 'ws:') {
    throw new Error('Instance gateway is not a WebSocket URL')
  }
  const endpointsOut: InstanceEndpoints = { api: normalizeApiOrigin(api), gateway: gateway.replace(/\/+$/, '') }
  const webapp = httpUrl(record.webapp)
  const invite = httpUrl(record.invite)
  if (webapp) endpointsOut.webapp = webapp
  if (invite) endpointsOut.invite = invite
  return endpointsOut
}

export async function discoverInstance(
  serverUrl: string,
  fetchFn: FetchLike,
  signal?: AbortSignal
): Promise<InstanceEndpoints> {
  const base = normalizeServerUrl(serverUrl)
  if (base === null) {
    throw new Error(`Not a server address: ${serverUrl}`)
  }
  const response = await fetchFn(`${base}${DISCOVERY_PATH}`, {
    headers: { accept: 'application/json' },
    signal
  })
  if (!response.ok) {
    throw new Error(`Instance discovery failed with HTTP ${response.status}`)
  }
  return parseDiscovery(await response.json())
}
