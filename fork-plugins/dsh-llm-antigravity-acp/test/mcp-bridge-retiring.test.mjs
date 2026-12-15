import assert from 'node:assert/strict';
import test from 'node:test';
import { McpBridge } from '../src/mcp-bridge.js';

test('McpBridge accepts notifications/cancelled and DELETE for retiring tenants while rejecting RPC requests and bad tokens', async () => {
    const active = new Map([['t-live', 'secret-live']]);
    const retiring = new Map([['t-old', 'secret-old']]);
    const bridge = new McpBridge({
        listTools: () => [{ name: 'demo', description: 'demo', inputSchema: { type: 'object', properties: {} } }],
        callTool: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
        authorize: (k, tok) => active.get(k) === tok,
        authorizeRetiring: (k, tok) => retiring.get(k) === tok,
    });
    await bridge.start();
    const base = bridge.url;
    try {
        const cancelRes = await fetch(`${base}/t-old`, {
            method: 'POST',
            headers: { authorization: 'Bearer secret-old', 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
        });
        assert.equal(cancelRes.status, 202);

        const delRes = await fetch(`${base}/t-old`, {
            method: 'DELETE',
            headers: { authorization: 'Bearer secret-old' },
        });
        assert.equal(delRes.status, 200);

        const listRes = await fetch(`${base}/t-old`, {
            method: 'POST',
            headers: { authorization: 'Bearer secret-old', 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        });
        assert.equal(listRes.status, 401);

        const badTokRes = await fetch(`${base}/t-old`, {
            method: 'POST',
            headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
        });
        assert.equal(badTokRes.status, 401);

        const liveRes = await fetch(`${base}/t-live`, {
            method: 'POST',
            headers: { authorization: 'Bearer secret-live', 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
        });
        assert.equal(liveRes.status, 200);
        const body = await liveRes.json();
        assert.equal(body.result.tools.length, 1);
    }
    finally {
        await bridge.close();
    }
});
