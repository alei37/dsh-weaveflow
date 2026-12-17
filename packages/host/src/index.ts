/**
 * dsh-weaveflow — Host Cordis plugin entry.
 *
 * Wires the collaboration canvas into DSH:
 *   - HTTP prefix route under `API_PREFIX` (RPC, SSE, asset proxy)
 *   - eight `canvas_*` agent tools (`canvas_list_boards`, `canvas_read`,
 *     `canvas_create_board`, `canvas_patch`, `canvas_auto_layout`,
 *     `canvas_propose`, `canvas_note_append`, `canvas_layout_check`)
 *   - `tools/pre-execute` strict-mode frozen-file write guard
 *   - one `WorkspaceStore` + fs watcher per canonical workspace root
 *
 * Every DSH service is optional and injected defensively: `apply()` never
 * throws when a service is missing, it logs and degrades. All DSH access goes
 * through `host-adapter.ts`; no `@deepseek-ai/*` package is imported.
 */

import { errorMessage, createHostLogger, type HostLoggerLike } from './host-adapter.js';
import { createHostAdapter } from './host-adapter.js';
import { normalizeHostConfig, WorkspaceRegistry } from './workspaces.js';
import { registerCanvasRoutes } from './rpc.js';
import { registerAgentTools } from './tools.js';
import { registerFrozenWriteGuard } from './guard.js';

export const name = 'dsh-weaveflow';

function pushDisposer(list: (() => void)[], value: unknown): void {
  if (!value) return;
  if (typeof value === 'function') {
    list.push(value as () => void);
    return;
  }
  const maybe = value as { dispose?: unknown };
  if (typeof maybe.dispose === 'function') {
    list.push(() => {
      try {
        (maybe.dispose as () => void).call(maybe);
      } catch {
        // ignore
      }
    });
  }
}

function pickService(source: any, serviceName: string): any {
  if (!source) return null;
  try {
    if (typeof source.get === 'function') {
      const value = source.get(serviceName);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    // ignore
  }
  try {
    const value = source[serviceName];
    if (value !== undefined && value !== null) return value;
  } catch {
    // ignore
  }
  return null;
}

type ServiceReady = (service: any) => void;

/**
 * Run `onReady` when the named optional service is available. Uses
 * `ctx.inject([name], cb)` (the DSH 0.3 pattern) so the registration happens
 * whenever the service starts, and falls back to a direct lookup for hosts /
 * tests without `inject`. Failures never propagate out of `apply()`.
 */
function installService(
  ctx: any,
  serviceName: string,
  logger: HostLoggerLike,
  push: (value: unknown) => void,
  onReady: ServiceReady,
  options: { silent?: boolean } = {},
): void {
  const run = (service: any): void => {
    try {
      onReady(service);
    } catch (error) {
      logger.error(`初始化 ${serviceName} 适配失败：${errorMessage(error)}`);
    }
  };
  if (typeof ctx?.inject === 'function') {
    try {
      const fiber = ctx.inject([serviceName], (serviceCtx: any) => {
        const service = pickService(serviceCtx, serviceName) ?? pickService(ctx, serviceName);
        if (!service) {
          if (!options.silent) logger.warn(`服务 ${serviceName} 不可用，相关功能降级`);
          return;
        }
        run(service);
      });
      push(fiber);
      return;
    } catch (error) {
      logger.warn(`ctx.inject(${serviceName}) 失败，尝试直接读取服务：${errorMessage(error)}`);
    }
  }
  const direct = pickService(ctx, serviceName);
  if (direct) {
    run(direct);
    return;
  }
  if (!options.silent) logger.warn(`服务 ${serviceName} 不可用，相关功能降级`);
}

/**
 * Cordis plugin apply. Returns the dispose function (plugin unload / reload);
 * a synchronous throw here is contained so the host never crashes on plugin
 * activation.
 */
export function apply(ctx: any, config: unknown = {}): () => void {
  const logger = createHostLogger(ctx?.logger, `[${name}]`);
  try {
    const hostConfig = normalizeHostConfig(config);
    const adapter = createHostAdapter(ctx, logger);
    const registry = new WorkspaceRegistry({ adapter, logger, config: hostConfig });
    const disposers: (() => void)[] = [];
    const push = (value: unknown): void => pushDisposer(disposers, value);

    // Session metadata/cwd resolution (needed by /context, /sessions, /assign).
    installService(
      ctx,
      'sessionController',
      logger,
      push,
      (service) => {
        adapter.setService('sessionController', service);
        logger.info('sessionController 已接入');
      },
      { silent: true },
    );

    // HTTP RPC + SSE + asset proxy.
    installService(ctx, 'webServer', logger, push, (service) => {
      adapter.setService('webServer', service);
      push(registerCanvasRoutes({ adapter, registry, logger }));
    });

    // Agent tools.
    installService(ctx, 'tools', logger, push, (service) => {
      adapter.setService('tools', service);
      push(registerAgentTools({ adapter, registry, logger }));
    });

    // Strict-mode frozen-file write guard (`tools/pre-execute`).
    try {
      push(registerFrozenWriteGuard({ adapter, registry, logger }));
    } catch (error) {
      logger.warn(`冻结写保护注册失败（已跳过）：${errorMessage(error)}`);
    }

    logger.info('dsh-weaveflow 已加载');
    return () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch (error) {
          logger.warn(`释放资源失败：${errorMessage(error)}`);
        }
      }
      try {
        registry.dispose();
      } catch (error) {
        logger.warn(`释放工作区失败：${errorMessage(error)}`);
      }
    };
  } catch (error) {
    logger.error(`插件初始化失败（已降级为空实现）：${errorMessage(error)}`);
    return () => {};
  }
}

export default { name, apply };
