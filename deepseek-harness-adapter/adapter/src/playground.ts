import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { AcpRuntime, RuntimeError, type RuntimeConfig, type TurnHandle } from '@agentarts/harness-dsh-runtime'
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'
import { waitForCredentialSetup, type CredentialProvider } from './credential.js'
import { modelProviderRows } from './patch.js'
import type { ModelSettings } from './types.js'

function endpointUrl(value: string, field: string, allowHttp = false): URL {
    let url: URL | undefined
    try { url = new URL(value) } catch { /* Report the field without disclosing the URL. */ }
    if (!url || (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) ||
        url.username || url.password || url.hash) {
        throw new RuntimeError(`Invalid Playground ${field} URL`, { statusCode: 400 })
    }
    return url
}

function modelSettings(input: NonNullable<ManagedAgentPlaygroundRequest['model_config']>): ModelSettings {
    const url = endpointUrl(input.base_url, 'model', input.credential_provider_name === undefined)
    const path = url.pathname.replace(/\/+$/, '')
    if (input.use_model_proxy && (path === '' || path === '/inference')) url.pathname = '/inference/v1'
    else if (!input.use_model_proxy && path === '') url.pathname = '/v1'
    return { provider: 'agentarts-model', name: input.name, baseUrl: url.href.replace(/\/$/, ''),
        protocol: 'openai-completions' }
}

async function preparePlayground(
    body: ManagedAgentPlaygroundRequest,
    defaults: RuntimeConfig,
    directory: string,
    provider: CredentialProvider,
    signal: AbortSignal,
): Promise<RuntimeConfig> {
    const model = body.model_config && modelSettings(body.model_config)
    const mcps = body.tools?.mcp_config
    const browser = body.tools?.browser
    const interpreter = body.tools?.code_interpreter
    for (const tool of [...(mcps ?? []), browser, interpreter]) {
        if (tool) endpointUrl(tool.endpoint, 'tool')
    }
    const names = new Set<string>()
    const ids = new Set<string>()
    for (const mcp of mcps ?? []) {
        if (names.has(mcp.name) || ids.has(mcp.id.toLowerCase())) {
            throw new RuntimeError('Duplicate Playground MCP gateway', { statusCode: 400 })
        }
        if (mcp.auth_type === 'api_key' && !mcp.credential_provider_name) {
            throw new RuntimeError('Playground MCP API key authentication requires a credential provider', { statusCode: 400 })
        }
        names.add(mcp.name)
        ids.add(mcp.id.toLowerCase())
    }
    const skillNames = new Set<string>()
    for (const { obs } of body.skills ?? []) {
        endpointUrl(obs.obs_url, 'skill')
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(obs.name) || obs.name.includes('..') ||
            obs.name.endsWith('.') || skillNames.has(obs.name.toLowerCase())) {
            throw new RuntimeError('Invalid or duplicate Playground skill name', { statusCode: 400 })
        }
        skillNames.add(obs.name.toLowerCase())
    }

    const providerNames = new Set(
        [body.model_config, ...(mcps ?? []), browser, interpreter]
            .flatMap(resource => resource?.credential_provider_name ? [resource.credential_provider_name] : []),
    )
    const credentials = new Map<string, string>()
    if (providerNames.size) {
        const wat = AgentArtsRuntimeContext.getWorkloadAccessToken()
        if (!wat) throw new RuntimeError('A workload access token is required for Playground credentials', { statusCode: 401 })
        const deadline = AbortSignal.timeout(10_000)
        const lookup = AbortSignal.any([signal, deadline])
        try {
            await waitForCredentialSetup(Promise.all([...providerNames].map(async name => {
                const key = await provider.resolveApiKey(name, wat, lookup)
                if (!key.trim() || /[\x00-\x1f\x7f]/u.test(key)) throw new Error('Invalid Agent Identity API key')
                credentials.set(name, key)
            })), lookup)
        } catch {
            signal.throwIfAborted()
            throw new RuntimeError('Could not resolve Playground credentials', { statusCode: deadline.aborted ? 504 : 502 })
        }
    }
    const keyFor = (resource: { credential_provider_name?: string }) =>
        resource.credential_provider_name ? credentials.get(resource.credential_provider_name) : undefined
    const acpEnv: Record<string, string> = { ...defaults.acpEnv, AGENTRUN_DIR: directory, DSH_ACP_CHILD_STDERR: 'capture' }
    const rows: Record<string, unknown>[] = []
    if (body.allowed_tools !== undefined) {
        acpEnv.AGENTARTS_PLAYGROUND_ALLOWED_TOOLS = JSON.stringify(body.allowed_tools)
    }
    if (body.skills !== undefined) {
        const skillRoot = join(directory, 'skills')
        if (body.skills.length) {
            const modulePath = new URL('../../plugins/dsh-agentarts-skill/src/playground.js', import.meta.url)
            const { preparePlaygroundSkills } = await import(modulePath.href)
            try {
                await preparePlaygroundSkills(body.skills.map(({ obs }) => obs), skillRoot, { signal })
            } catch {
                signal.throwIfAborted()
                throw new RuntimeError('Could not download or read a Playground skill archive', { statusCode: 502 })
            }
        }
        rows.push({ id: 'dsh-agentarts-skill', disabled: true },
            { id: 'skill-filesystem', config: { includeDefaultRoots: true, customSkillDirs: [skillRoot], watch: false } })
    }
    if (model && body.model_config) {
        acpEnv.MODEL_API_KEY = keyFor(body.model_config) ?? 'no-api-key'
        rows.push(...modelProviderRows(model),
            { id: 'agent-default-model', config: { provider: model.provider, model: model.name } },
            { id: 'acp', config: { provider: model.provider, model: model.name } })
    }
    if (browser) {
        acpEnv.DSH_AGENTARTS_BROWSER_ENABLED = 'true'
        acpEnv.DSH_AGENTARTS_BROWSER_PLAYGROUND = 'true'
        acpEnv.DSH_AGENTARTS_BROWSER_NAME = browser.name
        acpEnv.DSH_AGENTARTS_BROWSER_DATA_ENDPOINT = browser.endpoint
        acpEnv.AGENTARTS_BROWSER_DATA_ENDPOINT = browser.endpoint
        const key = keyFor(browser)
        acpEnv.DSH_AGENTARTS_BROWSER_AUTH_TYPE = key ? 'API_KEY' : 'IAM'
        acpEnv.DSH_AGENTARTS_BROWSER_API_KEY = key ?? ''
    }
    if (interpreter) {
        acpEnv.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT = interpreter.endpoint
        acpEnv.AGENTARTS_PLAYGROUND_INTERPRETER = JSON.stringify({
            name: interpreter.name, endpoint: interpreter.endpoint, key: keyFor(interpreter),
        })
        rows.push({ insert: [{ id: 'agentarts-code-interpreter',
            name: new URL('../../runtime/plugins/playground-code-interpreter.mjs', import.meta.url).href }] })
    }
    const acpArgs = [...defaults.acpArgs]
    if (rows.length) {
        const patch = join(directory, 'playground.patch.yml')
        await writeFile(patch, stringify(rows), { mode: 0o600 })
        acpArgs.push('--patch', patch)
    }
    return {
        ...defaults, acpArgs, acpEnv, childStderr: 'capture', verbose: false,
        ...(model ? { model: model.name, modelProvider: model.provider } : {}),
        ...(mcps === undefined ? {} : {
            gateway: { ...defaults.gateway, enabled: false },
            deployedMcpServers: mcps.map(mcp => {
                const key = keyFor(mcp)
                return { name: mcp.name, type: 'http', url: mcp.endpoint,
                    headers: key ? [{ name: mcp.auth_param_name ?? 'Authorization', value: `Bearer ${key}` }] : [] }
            }),
        }),
    }
}

/** A debug turn owns its child and files until it completes, including while it awaits an answer. */
export async function runPlaygroundTurn(
    body: ManagedAgentPlaygroundRequest,
    defaults: RuntimeConfig,
    provider: CredentialProvider,
    requestId: string,
    signal: AbortSignal,
): Promise<TurnHandle> {
    signal.throwIfAborted()
    const directory = await mkdtemp(join(tmpdir(), 'agentarts-playground-'))
    let runtime: AcpRuntime | undefined
    const cleanup = async () => {
        try { await runtime?.dispose() }
        finally { await rm(directory, { recursive: true, force: true, maxRetries: 3 }) }
    }
    try {
        const config = await preparePlayground(body, defaults, directory, provider, signal)
        signal.throwIfAborted()
        runtime = new AcpRuntime(config, true)
        const turn = await runtime.runTurn({
            sessionId: requestId, prompt: body.query, systemPrompt: body.system_prompt,
        }, signal, { requestId, interactivePermissions: true, turnControl: true, committedTextOnly: true })
        return { ...turn, result: turn.result.finally(cleanup) }
    } catch (error) {
        await cleanup()
        throw error
    }
}
