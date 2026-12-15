import { randomUUID } from 'node:crypto'
import { CodeInterpreter } from '@huaweicloud/agentarts-sdk/sdk/tools/code_interpreter'

export const name = 'agentarts-code-interpreter'
export const inject = ['tools']

export function apply(ctx) {
    const config = JSON.parse(process.env.AGENTARTS_PLAYGROUND_INTERPRETER)
    ctx.effect(() => ctx.tools.register({
        name: 'agentarts_code_interpreter',
        description: 'Execute Python or TypeScript in the configured AgentArts code interpreter sandbox.',
        parameters: {
            type: 'object',
            properties: {
                code: { type: 'string' },
                language: { type: 'string', enum: ['python', 'typescript'] },
            },
            required: ['code', 'language'],
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        async execute({ code, language }) {
            const interpreter = new CodeInterpreter(null, config.endpoint, config.key ? 'API_KEY' : 'IAM')
            try {
                await interpreter.startSession(config.name, `playground-${randomUUID()}`, config.key, 120)
                const result = await interpreter.invoke('execute_code', { code, language }, config.key)
                return { text: typeof result === 'string' ? result : JSON.stringify(result) }
            } catch {
                throw new Error('The AgentArts code interpreter could not execute the request')
            } finally {
                await interpreter.stopSession(config.key).catch(() => {})
            }
        },
    }), name)
}
