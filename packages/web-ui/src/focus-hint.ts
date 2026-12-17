/**
 * Dependency-chain focus hint text. Pure: safe to unit-test in node.
 * The hint shows only when a node is focused and at least one upstream or
 * downstream node is part of its dependency closure.
 */
export interface FocusHintChain {
  upstream: { size: number }
  downstream: { size: number }
}

export function dependencyFocusHint(chain: FocusHintChain | null | undefined): string | null {
  if (!chain) return null
  const upstream = chain.upstream?.size ?? 0
  const downstream = chain.downstream?.size ?? 0
  if (upstream + downstream <= 0) return null
  return `聚焦依赖链：${upstream} 上游 · ${downstream} 下游 · Esc 退出`
}
