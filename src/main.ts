import 'dotenv/config';

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { grpcOptions } from './grpc-options';
import {
  InventoryObservabilityInterceptor,
  inventoryLogger,
  observabilityEnabled,
  observeInventory,
} from './inventory/inventory-observability';

async function bootstrap() {
  const grpcAddress = process.env.GRPC_BIND ?? '127.0.0.1:50051';

  const app = await NestFactory.createMicroservice(
    AppModule,
    { ...grpcOptions(grpcAddress), logger: inventoryLogger() },
  );
  if (observabilityEnabled) {
    app.useGlobalInterceptors(new InventoryObservabilityInterceptor());
  }
  app.enableShutdownHooks();
  await app.listen();

  if (observabilityEnabled) observeInventory('inventory.started');
  else console.log(`Inventory gRPC listening at ${grpcAddress}`);
}

bootstrap().catch((error: unknown) => {
  if (observabilityEnabled) observeInventory('inventory.startup.failed', 'error');
  else console.error('Failed to start Inventory gRPC service', error);
  process.exitCode = 1;
});
