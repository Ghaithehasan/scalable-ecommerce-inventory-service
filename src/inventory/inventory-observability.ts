import { hostname } from 'node:os';
import type { Metadata, ServerUnaryCall } from '@grpc/grpc-js';
import type {
  ArgumentsHost,
  CallHandler,
  ExecutionContext,
  LoggerService,
  NestInterceptor,
} from '@nestjs/common';
import { tap } from 'rxjs';

export const observabilityEnabled = process.env.OBSERVABILITY_ENABLED === 'true';
const replica = hostname();
const methods = new Set(['GetStock', 'GetStocks', 'ReserveStock', 'ReleaseStock']);
const components = new Set([
  'NestFactory', 'InstanceLoader', 'NestMicroservice', 'ExceptionHandler',
  'TypeOrmModule', 'Server', 'ServerGrpc', 'InventoryService',
]);

type Level = 'info' | 'warn' | 'error';

export function observeInventory(
  event: string,
  level: Level = 'info',
  fields: {
    component?: string;
    correlation_id?: string;
    grpc_method?: string;
    grpc_code?: number;
  } = {},
): void {
  if (!observabilityEnabled) return;
  process.stdout.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service: 'inventory',
      replica,
      event,
      ...fields,
      correlation_id: fields.correlation_id ?? null,
    }) + '\n',
  );
}

export function observeRpc(host: ArgumentsHost, code: number): void {
  const rawId = host.switchToRpc().getContext<Metadata>()?.get('x-correlation-id')[0];
  const path = host.getArgByIndex<ServerUnaryCall<unknown, unknown>>(2)?.getPath();
  const method = path?.split('/').pop();

  observeInventory('grpc.request.completed', code === 0 ? 'info' : 'warn', {
    correlation_id:
      typeof rawId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(rawId)
        ? rawId
        : undefined,
    grpc_method: method && methods.has(method) ? method : 'unknown',
    grpc_code: code,
  });
}

export class InventoryObservabilityInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(tap(() => observeRpc(context, 0)));
  }
}

export function inventoryLogger(): LoggerService | undefined {
  if (!observabilityEnabled) return undefined;
  const log = (level: Level) => (_message: unknown, ...args: unknown[]) => {
    const context = args.at(-1);
    observeInventory('nest.log', level, {
      component: typeof context === 'string' && components.has(context) ? context : 'Nest',
    });
  };
  return { log: log('info'), warn: log('warn'), error: log('error'), fatal: log('error') };
}
