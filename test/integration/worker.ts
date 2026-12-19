// Integration-test worker: real D1 + R2 bindings through the Cloudflare adapters.
import { createCms } from '../../src/index.ts';
import { panelAssets } from '../../src/assets.ts';
import { d1Driver, r2Store } from '../../src/drivers/cloudflare/index.ts';

const cms = createCms((env: any) => ({
  basePath: '/admin',
  sql: d1Driver(env.DB),
  blob: r2Store(env.MEDIA),
  secret: env.CMS_SECRET,
  adminRole: 'admin',
  assets: panelAssets,
  seedAdminUser: { username: 'admin', password: 'password123' },
}));

export default {
  async fetch(request: Request, env: any): Promise<Response> {
    const res = await cms.fetch(request, env);
    return res ?? new Response('not found', { status: 404 });
  },
};
