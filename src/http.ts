import { z } from 'zod';
import { createHttpServer } from './http-server.ts';
import { createDashboardService } from './dashboard.ts';
import { createAlertService } from './alert-service.ts';

const configuration = z.object({
  port: z.coerce.number().int().min(1).max(65535),
}).safeParse({ port: process.env['PORT'] ?? 3301 });

if (!configuration.success) {
  console.error('PORT 必须是 1—65535 之间的整数。');
  process.exitCode = 1;
} else {
  const dashboard = createDashboardService();
  const alerts = createAlertService({ dashboard });
  const server = createHttpServer(undefined, dashboard, undefined, alerts);
  server.on('error', (error: Error) => {
    console.error(`HTTP 服务启动失败：${error.message}`);
    process.exitCode = 1;
  });
  server.listen(configuration.data.port, '127.0.0.1', () => {
    alerts.start();
    console.log(`东方财富行情服务：http://127.0.0.1:${configuration.data.port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
}
