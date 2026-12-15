import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { loadConfig } from '@agentarts/harness-dsh-runtime'
import { expect, it, vi } from 'vitest'
import { runPlaygroundTurn } from '../src/playground.js'

const acp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))

it('starts an isolated ACP turn with the selected resources and cleans up its files', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'playground-test-'))
    const snapshot = join(workspace, 'snapshot.json')
    const defaults = loadConfig({
        DSH_AGENT_CWD: workspace, AGENTRUN_DIR: workspace, DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: JSON.stringify(acp), DSH_SYSTEM_PROMPT: 'deployed prompt',
        AGENTRUN_ACP_MCP_SERVERS: JSON.stringify([{ name: 'deployed', type: 'http', url: 'https://deployed.example/mcp' }]),
    })
    defaults.acpEnv.FAKE_ACP_PLAYGROUND_SNAPSHOT = snapshot
    defaults.acpEnv.FAKE_ACP_EXPECT_MODEL_API_KEY = 'test-resource-key'
    const signal = AbortSignal.timeout(10_000)
    const resolveApiKey = vi.fn(async () => 'test-resource-key')
    try {
        const turn = await AgentArtsRuntimeContext.runInNewContext(() => {
            AgentArtsRuntimeContext.setWorkloadAccessToken('turn-wat')
            return runPlaygroundTurn({
                query: 'check prompt', system_prompt: 'debug prompt', allowed_tools: [],
                model_config: { name: 'debug-model', base_url: 'https://proxy.example',
                    use_model_proxy: true, credential_provider_name: 'shared' },
                tools: {
                    mcp_config: [{ id: '15218c5b-1bdb-48b2-9b96-778febc821d4', name: 'debug-mcp',
                        endpoint: 'https://mcp.example/mcp', auth_type: 'api_key', credential_provider_name: 'shared' }],
                    browser: { name: 'debug-browser', endpoint: 'https://browser.example', credential_provider_name: 'shared' },
                    code_interpreter: { name: 'debug-interpreter', endpoint: 'https://code.example' },
                },
            }, defaults, { resolveApiKey }, 'debug-turn', signal)
        })
        expect(await turn.result).toMatchObject({ ok: true, output: 'debug prompt' })
        expect(resolveApiKey).toHaveBeenCalledExactlyOnceWith('shared', 'turn-wat', expect.any(AbortSignal))
        const launch = JSON.parse(await readFile(snapshot, 'utf8'))
        expect(launch).toMatchObject({
            allowedTools: '[]', browser: 'debug-browser', interpreter: true,
            mcp: [{ name: 'debug-mcp', url: 'https://mcp.example/mcp', authenticated: true }],
        })
        expect(launch.patch).toContain('https://proxy.example/inference/v1')
        expect(launch.patch).not.toContain('test-resource-key')
        expect(launch.sandbox).not.toBe(workspace)
        await expect(stat(launch.sandbox)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(defaults.acpEnv.AGENTRUN_DIR).toBe(workspace)
        expect(defaults.deployedMcpServers?.map(server => server.name)).toEqual(['deployed'])
        expect(defaults.systemPrompt?.text).toBe('deployed prompt')
    } finally {
        await rm(workspace, { recursive: true, force: true })
    }
})

it('requires the request WAT before resolving a credential provider', async () => {
    const resolveApiKey = vi.fn()
    await expect(runPlaygroundTurn({
        query: 'debug', model_config: { name: 'model', base_url: 'https://model.example/v1', credential_provider_name: 'provider' },
    }, loadConfig({}), { resolveApiKey }, 'debug-turn', AbortSignal.timeout(2_000))).rejects.toMatchObject({ statusCode: 401 })
    expect(resolveApiKey).not.toHaveBeenCalled()
})
