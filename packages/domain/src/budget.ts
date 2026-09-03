/** Budget — pricing table (list prices, not invoices) and cost accounting over provider-reported usage. */
import { z } from 'zod'
import YAML from 'yaml'

export const ModelPrice = z.object({
  input_per_1k: z.number().min(0),
  output_per_1k: z.number().min(0),
  cache_read_per_1k: z.number().min(0).optional(),
  cache_write_per_1k: z.number().min(0).optional(),
})
export type ModelPrice = z.infer<typeof ModelPrice>

export const PricingTable = z.object({
  default: ModelPrice,
  /** Keyed by `provider/model` or bare `model`. */
  models: z.record(z.string(), ModelPrice).default({}),
})
export type PricingTable = z.infer<typeof PricingTable>

export const DEFAULT_PRICING: PricingTable = {
  default: { input_per_1k: 0.0015, output_per_1k: 0.002 },
  models: {},
}

export function parsePricingYaml(text: string): PricingTable {
  const raw = YAML.parse(text) ?? {}
  return PricingTable.parse({ default: raw.default ?? DEFAULT_PRICING.default, models: raw.models ?? {} })
}

export interface Usage { input_tokens: number; output_tokens: number; cache_read_tokens?: number; cache_write_tokens?: number }

export function priceFor(table: PricingTable, provider: string, model: string): ModelPrice {
  return table.models[`${provider}/${model}`] ?? table.models[model] ?? table.default
}

export function costUsd(table: PricingTable, provider: string, model: string, u: Usage): number {
  const p = priceFor(table, provider, model)
  const cr = u.cache_read_tokens ?? 0
  const cw = u.cache_write_tokens ?? 0
  return (u.input_tokens / 1000) * p.input_per_1k + (u.output_tokens / 1000) * p.output_per_1k
    + (cr / 1000) * (p.cache_read_per_1k ?? p.input_per_1k * 0.1) + (cw / 1000) * (p.cache_write_per_1k ?? p.input_per_1k * 1.25)
}

/** Pessimistic pre-flight estimate for a stage: N workers × (prompt estimate + headroom + max output). */
export function preflightEstimateUsd(table: PricingTable, provider: string, model: string, workers: number, promptChars: number, opts = { headroomTokens: 4000, maxOutputTokens: 4096, stepsPerWorker: 3 }): number {
  const inputTokens = Math.ceil(promptChars / 4) + opts.headroomTokens
  const perCall = costUsd(table, provider, model, { input_tokens: inputTokens, output_tokens: opts.maxOutputTokens })
  return Math.max(1, workers) * opts.stepsPerWorker * perCall
}

export function roughTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}
