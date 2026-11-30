// Push live events to a shop's connected agents / admin panels over WebSocket.
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { queryAll, del, keys } from './db.mjs';

let client;
function wsClient() {
  if (!client) client = new ApiGatewayManagementApiClient({ endpoint: process.env.WS_ENDPOINT });
  return client;
}

/**
 * Send { type, data } to every live connection of a shop.
 * roles: optional filter, e.g. ['agent'] or ['owner'].
 * Never throws: a failed push must not fail the API call (agents also poll on reconnect).
 */
export async function pushToShop(shopId, type, data, roles) {
  try {
    const conns = await queryAll({ pk: `SHOP#${shopId}`, skPrefix: 'CONN#' });
    const targets = roles ? conns.filter((c) => roles.includes(c.role)) : conns;
    const payload = Buffer.from(JSON.stringify({ type, data, at: new Date().toISOString() }));
    await Promise.all(
      targets.map(async (c) => {
        try {
          await wsClient().send(new PostToConnectionCommand({ ConnectionId: c.connectionId, Data: payload }));
        } catch (err) {
          if (err?.name === 'GoneException' || err?.$metadata?.httpStatusCode === 410) {
            await Promise.allSettled([del(keys.shopConn(shopId, c.connectionId)), del(keys.conn(c.connectionId))]);
          } else {
            console.warn('push failed', c.connectionId, err?.name);
          }
        }
      }),
    );
  } catch (err) {
    console.warn('pushToShop failed', err);
  }
}

export async function sendToConnection(connectionId, type, data) {
  await wsClient().send(
    new PostToConnectionCommand({
      ConnectionId: connectionId,
      Data: Buffer.from(JSON.stringify({ type, data, at: new Date().toISOString() })),
    }),
  );
}
