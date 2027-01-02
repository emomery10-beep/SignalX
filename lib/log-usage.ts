import { createServiceClient } from '@/lib/supabase/server'

const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  haiku:        { input: 0.80,  output: 4.0   },  // per 1M tokens
  sonnet:       { input: 3.0,   output: 15.0  },
  opus:         { input: 15.0,  output: 75.0  },
  // Groq models
  // Groq's current models. NOTE: rates below are approximate (qwen3.8 uses qwen3-32b's published rate as a stand-in) —
  // verify against console.groq.com/docs/pricing; api_usage cost for these models is only as accurate as this table.
  'openai/gpt-oss-120b':                          { input: 0.15, output: 0.60 },
  'openai/gpt-oss-20b':                           { input: 0.075, output: 0.30 },
  'qwen/qwen3.8-27b':                             { input: 0.29, output: 0.59 },
  'llama-3.3-70b-versatile':                     { input: 0.59, output: 0.79 },
  'llama-3.1-8b-instant':                         { input: 0.05, output: 0.08 },
  'meta-llama/llama-4-scout-17b-16e-instruct':    { input: 0.11, output: 0.34 },
}

function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  // Exact Groq model match first
  if (MODEL_PRICING[model]) {
    const p = MODEL_PRICING[model]
    return (inputTokens * p.input + outputTokens * p.output) / 1_000_000
  }
  // Claude tier fallback — default to haiku (cheapest) rather than sonnet,
  // since unmatched models here are far more likely to be a new cheap Groq
  // model than an actual Sonnet call (those are logged with an exact match).
  const tier = model.includes('opus') ? 'opus' : model.includes('sonnet') ? 'sonnet' : 'haiku'
  const p = MODEL_PRICING[tier]
  return (inputTokens * p.input + outputTokens * p.output) / 1_000_000
}

export function logUsage(opts: {
  route: string
  model: string
  usage: { input_tokens: number; output_tokens: number }
  userId?: string | null
}) {
  // Fire-and-forget — never await this in a hot path
  Promise.resolve().then(async () => {
    try {
      const supabase = createServiceClient()
      await supabase.from('api_usage').insert({
        route: opts.route,
        model: opts.model,
        user_id: opts.userId ?? null,
        input_tokens: opts.usage.input_tokens,
        output_tokens: opts.usage.output_tokens,
        cost_usd: costUsd(opts.model, opts.usage.input_tokens, opts.usage.output_tokens),
      })
    } catch {
      // Never throw — logging must not break the caller
    }
  })
}
