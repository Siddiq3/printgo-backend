// DynamoDB single-table access.
//
// Item layout (PK / SK):
//   SHOP#<shopId>        META                 shop profile, pricing, settings, plan, printers
//   EMAIL#<email>        LOOKUP               -> shopId   (unique login email)
//   SLUG#<slug>          LOOKUP               -> shopId   (unique public link)
//   SHOPKEY#<6 digits>   LOOKUP               -> shopId   (agent pairing key)
//   SHOP#<shopId>        AGENT#<agentId>      paired Windows agent (token hash, printers, lastSeen)
//   AGENTTOKEN#<sha256>  LOOKUP               -> shopId, agentId
//   SHOP#<shopId>        USAGE#<YYYY-MM-DD>   pages printed that IST day (plan limit)
//   SHOP#<shopId>        CONN#<connectionId>  live WebSocket connection (agent / owner)
//   CONN#<connectionId>  META                 -> shopId, role
//   JOB#<jobId>          META                 print job; GSI1PK=SHOP#<id>#JOBS, GSI1SK=<createdAt>#<jobId>
//   SUBORDER#<orderId>   META                 Cashfree plan order; GSI1PK=SHOP#<id>#SUBS
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export const TABLE = process.env.TABLE_NAME;

export const keys = {
  shop: (shopId) => ({ PK: `SHOP#${shopId}`, SK: 'META' }),
  email: (email) => ({ PK: `EMAIL#${email}`, SK: 'LOOKUP' }),
  slug: (slug) => ({ PK: `SLUG#${slug}`, SK: 'LOOKUP' }),
  shopKey: (key) => ({ PK: `SHOPKEY#${key}`, SK: 'LOOKUP' }),
  agent: (shopId, agentId) => ({ PK: `SHOP#${shopId}`, SK: `AGENT#${agentId}` }),
  agentToken: (hash) => ({ PK: `AGENTTOKEN#${hash}`, SK: 'LOOKUP' }),
  usage: (shopId, day) => ({ PK: `SHOP#${shopId}`, SK: `USAGE#${day}` }),
  shopConn: (shopId, connId) => ({ PK: `SHOP#${shopId}`, SK: `CONN#${connId}` }),
  conn: (connId) => ({ PK: `CONN#${connId}`, SK: 'META' }),
  job: (jobId) => ({ PK: `JOB#${jobId}`, SK: 'META' }),
  subOrder: (orderId) => ({ PK: `SUBORDER#${orderId}`, SK: 'META' }),
};

export async function get(key, opts = {}) {
  const res = await client.send(new GetCommand({ TableName: TABLE, Key: key, ConsistentRead: opts.consistent }));
  return res.Item || null;
}

export function put(item, opts = {}) {
  return client.send(
    new PutCommand({
      TableName: TABLE,
      Item: item,
      ConditionExpression: opts.condition,
      ExpressionAttributeNames: opts.names,
      ExpressionAttributeValues: opts.values,
    }),
  );
}

export function del(key, opts = {}) {
  return client.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: key,
      ConditionExpression: opts.condition,
      ExpressionAttributeNames: opts.names,
      ExpressionAttributeValues: opts.values,
    }),
  );
}

/**
 * update(key, { set: {a: 1}, remove: ['b'], add: {count: 1}, condition, names, values })
 * Builds the expression for you. Returns the new item (ALL_NEW).
 */
export async function update(key, { set = {}, remove = [], add = {}, condition, names = {}, values = {} } = {}) {
  const exprNames = { ...names };
  const exprValues = { ...values };
  const parts = [];
  let i = 0;

  const setParts = [];
  for (const [field, value] of Object.entries(set)) {
    if (value === undefined) continue;
    const n = `#s${i}`;
    const v = `:s${i}`;
    exprNames[n] = field;
    exprValues[v] = value;
    setParts.push(`${n} = ${v}`);
    i++;
  }
  if (setParts.length) parts.push(`SET ${setParts.join(', ')}`);

  const addParts = [];
  for (const [field, value] of Object.entries(add)) {
    const n = `#a${i}`;
    const v = `:a${i}`;
    exprNames[n] = field;
    exprValues[v] = value;
    addParts.push(`${n} ${v}`);
    i++;
  }
  if (addParts.length) parts.push(`ADD ${addParts.join(', ')}`);

  const removeParts = remove.map((field) => {
    const n = `#r${i++}`;
    exprNames[n] = field;
    return n;
  });
  if (removeParts.length) parts.push(`REMOVE ${removeParts.join(', ')}`);

  const res = await client.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: key,
      UpdateExpression: parts.join(' '),
      ConditionExpression: condition,
      ExpressionAttributeNames: Object.keys(exprNames).length ? exprNames : undefined,
      ExpressionAttributeValues: Object.keys(exprValues).length ? exprValues : undefined,
      ReturnValues: 'ALL_NEW',
    }),
  );
  return res.Attributes;
}

export async function query({ pk, skPrefix, skBetween, index, limit, cursor, forward = true, filter, names, values }) {
  const pkName = index ? 'GSI1PK' : 'PK';
  const skName = index ? 'GSI1SK' : 'SK';
  const exprNames = { '#pk': pkName, ...(names || {}) };
  const exprValues = { ':pk': pk, ...(values || {}) };
  let cond = '#pk = :pk';
  if (skPrefix) {
    exprNames['#sk'] = skName;
    exprValues[':skp'] = skPrefix;
    cond += ' AND begins_with(#sk, :skp)';
  } else if (skBetween) {
    exprNames['#sk'] = skName;
    exprValues[':sk1'] = skBetween[0];
    exprValues[':sk2'] = skBetween[1];
    cond += ' AND #sk BETWEEN :sk1 AND :sk2';
  }
  const res = await client.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: index,
      KeyConditionExpression: cond,
      FilterExpression: filter,
      ExpressionAttributeNames: exprNames,
      ExpressionAttributeValues: exprValues,
      Limit: limit,
      ScanIndexForward: forward,
      ExclusiveStartKey: cursor ? JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) : undefined,
    }),
  );
  return {
    items: res.Items || [],
    cursor: res.LastEvaluatedKey ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString('base64url') : null,
  };
}

/** Query every page (use only for small partitions). */
export async function queryAll(params) {
  const out = [];
  let cursor;
  do {
    const page = await query({ ...params, cursor });
    out.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/** items: [{ put: {item, condition} } | { del: {key, condition} } | { update: {...raw Update} } | { check: {...} }] */
export function transact(items) {
  return client.send(
    new TransactWriteCommand({
      TransactItems: items.map((t) => {
        if (t.put) {
          return {
            Put: {
              TableName: TABLE,
              Item: t.put.item,
              ConditionExpression: t.put.condition,
              ExpressionAttributeNames: t.put.names,
              ExpressionAttributeValues: t.put.values,
            },
          };
        }
        if (t.del) {
          return {
            Delete: {
              TableName: TABLE,
              Key: t.del.key,
              ConditionExpression: t.del.condition,
              ExpressionAttributeNames: t.del.names,
              ExpressionAttributeValues: t.del.values,
            },
          };
        }
        if (t.update) return { Update: { TableName: TABLE, ...t.update } };
        throw new Error('Unknown transact item');
      }),
    }),
  );
}

export const isConditionFailure = (err) =>
  err?.name === 'ConditionalCheckFailedException' ||
  (err?.name === 'TransactionCanceledException' &&
    (err.CancellationReasons || []).some((r) => r?.Code === 'ConditionalCheckFailed'));
