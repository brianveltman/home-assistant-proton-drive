import { describe, expect, test } from 'bun:test';

import { createBridgeService } from '../src/http/service';
import { ConsoleTelemetry } from '../src/logger';
import type { BridgeContext } from '../src/proton/bridgeContext';

describe('GET /api/v1/health', () => {
    test('reports the version of the build, without a token', async () => {
        const service = createBridgeService({
            // The health route does not use the Proton side.
            bridge: {} as BridgeContext,
            apiToken: `pdb_${'0'.repeat(64)}`,
            version: '1.4.0-beta.12',
            logger: new ConsoleTelemetry('error').getLogger('http'),
        });
        const response = await service.fetch(new Request('http://bridge/api/v1/health'));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ status: 'ok', version: '1.4.0-beta.12' });
    });
});
