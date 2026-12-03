import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { Dispatcher, getGlobalDispatcher, ProxyAgent, setGlobalDispatcher, Socks5ProxyAgent } from 'undici'

interface Rule {
  hosts: string[]
  target: Dispatcher | Error
}

class HostRouter extends Dispatcher {
  readonly fallback: Dispatcher
  private readonly rules: Rule[]

  constructor(fallback: Dispatcher, rules: Rule[]) {
    super()
    this.fallback = fallback
    this.rules = rules
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    if (!opts.origin || opts.upgrade || opts.method === 'CONNECT') return this.fallback.dispatch(opts, handler)
    const host = new URL(opts.origin).hostname.toLowerCase().replace(/\.$/, '')
    const rule = this.rules.find(rule => rule.hosts.some(pattern => pattern.startsWith('*.')
      ? host.endsWith(pattern.slice(1))
      : host === pattern))
    if (rule?.target instanceof Error) throw rule.target
    return (rule?.target ?? this.fallback).dispatch(opts, handler)
  }
}

function table(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function proxyAgent(profile: unknown, env: NodeJS.ProcessEnv): Dispatcher {
  if (!table(profile) || Object.hasOwn(profile, 'url') === Object.hasOwn(profile, 'url_env')) {
    throw new Error('url 和 url_env 必须二选一')
  }
  let value = profile.url
  if (Object.hasOwn(profile, 'url_env')) {
    if (typeof profile.url_env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(profile.url_env)) {
      throw new Error('url_env 必须是有效的环境变量名')
    }
    value = env[profile.url_env]
    if (!value) throw new Error('url_env 对应的环境变量未设置或为空')
  }
  try {
    if (typeof value !== 'string' || !/^(?:https?|socks5h?):\/\//i.test(value)) throw new Error()
    const url = new URL(value)
    if (!url.hostname || url.port === '0' || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) throw new Error()
    const username = decodeURIComponent(url.username)
    const password = decodeURIComponent(url.password)
    if (Boolean(username) !== Boolean(password)) throw new Error()
    if (url.protocol === 'socks5h:') url.protocol = 'socks5:' // Undici SOCKS5 already resolves DNS at the proxy.
    return url.protocol === 'socks5:' ? new Socks5ProxyAgent(url) : new ProxyAgent(url.href)
  } catch {
    // URL errors from Node/TOML/Undici can quote the original input; do not surface them.
    throw new Error('代理 URL 无效：请使用 http(s):// 或 socks5(h)://，用户名和密码需成对填写并做 URL 编码')
  }
}

export function createProxyRouter(source: string, fallback: Dispatcher, env: NodeJS.ProcessEnv = process.env): { dispatcher: HostRouter; warning?: string } {
  let config: Record<string, unknown>
  try {
    config = parse(source)
  } catch {
    throw new Error('不是有效的 TOML')
  }
  if (!table(config.proxies) || !Array.isArray(config.rules) || config.rules.length === 0) {
    throw new Error('需要 [proxies.<名称>] 和至少一条 [[rules]]')
  }
  const profiles = config.proxies
  const warnings = new Set<string>()
  const targets = new Map<string, Dispatcher | Error>()
  const rules = config.rules.map((rule: unknown, index: number): Rule => {
    const where = `第 ${index + 1} 条规则`
    if (!table(rule) || !Array.isArray(rule.hosts) || rule.hosts.length === 0 || !rule.hosts.every(host =>
      typeof host === 'string' && /^(?:\*\.)?[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(host))) {
      throw new Error(`${where}：hosts 必须是域名列表（支持 *.example.com）`)
    }
    const name = rule.proxy
    if (typeof name !== 'string' || !name) throw new Error(`${where}：缺少 proxy`)
    let target = targets.get(name)
    if (!target) {
      try {
        if (!Object.hasOwn(profiles, name)) throw new Error('proxy 没有对应的代理配置')
        target = proxyAgent(profiles[name], env)
      } catch (error) {
        target = new Error(`Wisp 代理配置：${where}：${(error as Error).message}`)
        warnings.add(target.message)
      }
      targets.set(name, target)
    }
    return { hosts: rule.hosts.map(host => host.toLowerCase()), target }
  })
  return { dispatcher: new HostRouter(fallback, rules), warning: [...warnings].join('；') || undefined }
}

const proxyStateKey = Symbol.for('pi-wisp-client/proxy/v1')
interface ProxyState { fallback?: Dispatcher; warning?: string }
const shared = globalThis as typeof globalThis & { [proxyStateKey]?: ProxyState }

export function installProxy(path = join(homedir(), '.wisp-proxy.toml')): ProxyState {
  // The dispatcher belongs to the Node process, not to an individual pi session.
  if (shared[proxyStateKey]) return shared[proxyStateKey]
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { warning: '无法读取 ~/.wisp-proxy.toml' }
  }
  const fallback = getGlobalDispatcher()
  let router: ReturnType<typeof createProxyRouter>
  try {
    router = createProxyRouter(source, fallback)
  } catch (error) {
    return { warning: `未启用 Wisp 代理：~/.wisp-proxy.toml ${(error as Error).message}` }
  }
  setGlobalDispatcher(router.dispatcher)
  return shared[proxyStateKey] = { fallback, warning: router.warning }
}

export function fetchGateway(url: string, init: RequestInit): Promise<Response> {
  // Gateway media keeps the host's dispatcher even if its domain matches a proxy rule.
  const fallback = shared[proxyStateKey]?.fallback
  const options = fallback ? { ...init, dispatcher: fallback } : init
  return fetch(url, options)
}
