/** What a `/models` call reports, and how much of an endpoint's model row can be read from it. */
import { describe, expect, it } from 'vitest'
import { readProbedModel } from '../src/backends.ts'

describe('readProbedModel', () => {
  it('reads the plain OpenAI row, where only the id is promised', () => {
    expect(readProbedModel({ id: 'gpt-4o-mini', object: 'model' })).toEqual({ id: 'gpt-4o-mini' })
  })

  it('reads the context window and the output cap from an OpenRouter row', () => {
    expect(readProbedModel({ id: 'mistral/large', name: 'Mistral Large', context_length: 131072, top_provider: { max_completion_tokens: 16384 } }))
      .toEqual({ id: 'mistral/large', name: 'Mistral Large', contextWindow: 131072, maxTokens: 16384 })
  })

  it('reads LM Studio, which reports the width the model can take', () => {
    expect(readProbedModel({ id: 'qwen3.8-27b@q6_k_xl', max_context_length: 262144, loaded_context_length: 131072 }))
      .toMatchObject({ id: 'qwen3.8-27b@q6_k_xl', contextWindow: 262144 })
  })

  it('reads Open WebUI over Ollama, where the architecture prefixes the key', () => {
    const row = { id: 'gemma-4-31b-it', name: 'Gemma 4 31B', ollama: { model_info: { 'gemma3.context_length': 131072, 'gemma3.attention.head_count': 16 } }, info: { params: { num_predict: 8192 } } }
    expect(readProbedModel(row)).toEqual({ id: 'gemma-4-31b-it', name: 'Gemma 4 31B', contextWindow: 131072, maxTokens: 8192 })
  })

  it('reads num_ctx from the Open WebUI model parameters', () => {
    expect(readProbedModel({ id: 'llama3', info: { params: { num_ctx: '32768' } } })).toMatchObject({ contextWindow: 32768 })
  })

  it('invents nothing: a row with no numbers leaves both fields empty, and a zero is not a width', () => {
    expect(readProbedModel({ id: 'x', context_length: 0, max_tokens: -1 })).toEqual({ id: 'x' })
    expect(readProbedModel({})).toEqual({ id: '' })
  })
})
