import { createGateway } from './lib/gateway.js'
import { mountDshGo } from './lib/dshgo.js'

export const name = 'wb-gateway'

/**
 * Cordis host plugin entry.
 * Starts the local WorkBuddy gateway when DSH boots and stops it on dispose.
 * Startup failures are logged, never thrown into the host loader.
 */
export function apply(ctx, config = {}) {
  const logger = ctx?.logger
  let gateway
  try {
    gateway = createGateway({ ...config, logger })
  } catch (error) {
    logger?.error?.(`wb-gateway: init failed: ${error?.stack ?? error}`)
    return
  }

  ctx.effect(() => {
    gateway.start().catch((error) => {
      logger?.error?.(`wb-gateway: start failed: ${error?.message ?? error}`)
    })
    return () => {
      gateway.stop().catch(() => {})
    }
  })

  // dsh-go 手机 App 原生面板 / 状态条（没有 dshGo 桥接的宿主自动跳过）
  try {
    ctx.inject(['dshGo'], (scoped) => mountDshGo(scoped, gateway))
  } catch (error) {
    logger?.warn?.(`wb-gateway: dshGo mount skipped: ${error?.message ?? error}`)
  }

  logger?.info?.(
    `wb-gateway: plugin loaded, gateway on http://${gateway.host}:${gateway.port} (auto-start with DSH)`,
  )
}
