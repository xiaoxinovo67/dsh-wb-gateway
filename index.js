import { createGateway } from './lib/gateway.js'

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

  logger?.info?.(
    `wb-gateway: plugin loaded, gateway on http://${gateway.host}:${gateway.port} (auto-start with DSH)`,
  )
}
