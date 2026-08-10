import { connectWms, connectBc, sql } from './db.js';
import { logger } from './logger.js';
import { BC_HEADER_TABLE, BC_LINE_TABLE, PC_UOM_ITEMS } from './constants.js';

// Force specific items to be relayed to BC with a UOM of PC instead of KG
const resolveUom = (itemNo, uom) =>
  PC_UOM_ITEMS.has(itemNo) ? 'PC' : (uom || 'KG');
const BATCH_SIZE_ORDERS = 400;

const syncOrders = async (wmsPool, bcPool) => {
  const ordersResult = await wmsPool.request()
    .input('top', sql.Int, BATCH_SIZE_ORDERS)
    .query(`
      SELECT TOP (@top) production_order_no
      FROM (
        SELECT production_order_no, id
        FROM dbo.wms_production_header
        WHERE synced_to_bc_at IS NULL
          AND production_date >= DATEADD(day, -1, CAST(GETDATE() AS date))
        UNION ALL
        SELECT production_order_no, id
        FROM dbo.wms_production_line
        WHERE synced_to_bc_at IS NULL
          AND production_date >= DATEADD(day, -1, CAST(GETDATE() AS date))
      ) AS pending
      GROUP BY production_order_no
      ORDER BY MIN(id)
    `);

  const orderNos = ordersResult.recordset.map(r => r.production_order_no);
  if (!orderNos.length) return { headersInserted: 0, linesInserted: 0, ordersProcessed: 0 };

  const bindOrderParams = (req) => {
    orderNos.forEach((no, i) => req.input(`order${i}`, sql.NVarChar, no));
    return req;
  };
  const orderInClause = orderNos.map((_, i) => `@order${i}`).join(',');

  const headersResult = await bindOrderParams(wmsPool.request()).query(`
    SELECT
      id,
      batch_id,
      production_order_no,
      item_no,
      quantity,
      ISNULL(uom, 'KG') AS uom,
      location_code,
      ISNULL(bin_code, '') AS bin_code,
      ISNULL(created_by, 'wms_sync') AS created_by,
      ISNULL(line_no, 1000) AS line_no,
      routing,
      order_type,
      production_date,
      ISNULL(status, 0) AS status
    FROM dbo.wms_production_header
    WHERE synced_to_bc_at IS NULL
      AND production_date >= DATEADD(day, -1, CAST(GETDATE() AS date))
      AND production_order_no IN (${orderInClause})
    ORDER BY id
  `);

  const linesResult = await bindOrderParams(wmsPool.request()).query(`
    SELECT
      id,
      batch_id,
      production_order_no,
      line_no,
      item_no,
      quantity,
      ISNULL(uom, 'KG') AS uom,
      location_code,
      ISNULL(bin_code, '') AS bin_code,
      entry_type,
      order_type,
      production_date,
      ISNULL(status, 0) AS status,
      ISNULL(created_by, 'wms_sync') AS created_by
    FROM dbo.wms_production_line
    WHERE synced_to_bc_at IS NULL
      AND production_date >= DATEADD(day, -1, CAST(GETDATE() AS date))
      AND production_order_no IN (${orderInClause})
    ORDER BY id
  `);

  const headers = headersResult.recordset;
  const lines = linesResult.recordset;

  const headerByOrder = new Map();
  const headerIdsByOrder = new Map();
  for (const h of headers) {
    if (!headerByOrder.has(h.production_order_no)) {
      headerByOrder.set(h.production_order_no, h);
    }
    if (!headerIdsByOrder.has(h.production_order_no)) {
      headerIdsByOrder.set(h.production_order_no, []);
    }
    headerIdsByOrder.get(h.production_order_no).push(h.id);
  }

  for (const [orderNo, ids] of headerIdsByOrder.entries()) {
    if (ids.length > 1) {
      logger.warn(`Duplicate WMS headers for ${orderNo}; only one header will be inserted to BC`);
    }
  }

  const linesByOrder = new Map();
  for (const l of lines) {
    if (!linesByOrder.has(l.production_order_no)) linesByOrder.set(l.production_order_no, []);
    linesByOrder.get(l.production_order_no).push(l);
  }

  const allBatchIds = [...new Set([
    ...headers.map(h => h.batch_id),
    ...lines.map(l => l.batch_id),
  ].filter(Boolean))];
  const allOrderTypes = [...new Set([
    ...headers.map(h => h.order_type || 'UNK'),
    ...lines.map(l => l.order_type || 'UNK'),
  ])];

  const headerLogIds = [];
  const lineLogIds = [];
  for (const orderType of allOrderTypes) {
    const firstHeaderBatch =
      headers.find(h => (h.order_type || 'UNK') === orderType)?.batch_id;
    const firstLineBatch =
      lines.find(l => (l.order_type || 'UNK') === orderType)?.batch_id;

    if (firstHeaderBatch) {
      const logId = await startSyncLog(wmsPool, firstHeaderBatch, 'HEADER', orderType);
      headerLogIds.push({ orderType, logId });
    }
    if (firstLineBatch) {
      const logId = await startSyncLog(wmsPool, firstLineBatch, 'LINE', orderType);
      lineLogIds.push({ orderType, logId });
    }
  }

  let headersInserted = 0;
  let linesInserted = 0;
  const processedHeaderIds = [];
  const processedLineIds = [];

  try {
    for (const orderNo of orderNos) {
      const h = headerByOrder.get(orderNo);

      if (h) {
        try {
          const insertResult = await bcPool.request()
              .input('no', sql.NVarChar, h.production_order_no)
              .input('item', sql.NVarChar, h.item_no)
              .input('qty', sql.Decimal(18, 4), Number(h.quantity))
              .input('uom', sql.NVarChar, resolveUom(h.item_no, h.uom))
              .input('loc', sql.NVarChar, h.location_code)
              .input('bin', sql.NVarChar, h.bin_code || '')
              .input('user', sql.NVarChar, h.created_by || 'wms_sync')
              .input('lineNo', sql.Int, h.line_no || 1000)
              .input('routing', sql.NVarChar, h.routing)
              .input('date', sql.DateTime, h.production_date)
              .input('status', sql.Int, h.status || 0)
              .query(`
                INSERT INTO ${BC_HEADER_TABLE} (
                  [Production Order No_],
                  [Item No_],
                  [Quantity],
                  [UOM],
                  [Location Code],
                  [Bin Code],
                  [User],
                  [Line No_],
                  [Routing],
                  [Date Time],
                  [Status]
                )
                SELECT
                  @no, @item, @qty, @uom, @loc, @bin,
                  @user, @lineNo, @routing, @date, @status
                WHERE NOT EXISTS (
                  SELECT 1
                  FROM ${BC_HEADER_TABLE} WITH (UPDLOCK, HOLDLOCK)
                  WHERE [Production Order No_] = @no
                )
              `);

          if ((insertResult.rowsAffected?.[0] || 0) > 0) {
            headersInserted++;
            logger.info(`Inserted header ${h.production_order_no}`);
          } else {
            logger.info(`Header already exists in BC: ${h.production_order_no}`);
          }

          processedHeaderIds.push(...(headerIdsByOrder.get(orderNo) || [h.id]));
        } catch (err) {
          logger.error(`Header insert failed ${h.production_order_no}: ${err.message}`);
        }
      }

      const orderLines = linesByOrder.get(orderNo) || [];
      for (const l of orderLines) {
        try {
          const insertResult = await bcPool.request()
              .input('no', sql.NVarChar, l.production_order_no)
              .input('line', sql.Int, l.line_no)
              .input('item', sql.NVarChar, l.item_no)
              .input('qty', sql.Decimal(18, 4), Number(l.quantity))
              .input('uom', sql.NVarChar, resolveUom(l.item_no, l.uom))
              .input('loc', sql.NVarChar, l.location_code)
              .input('bin', sql.NVarChar, l.bin_code || '')
              .input('entry', sql.Int, l.entry_type)
              .input('date', sql.DateTime, l.production_date)
              .input('user', sql.NVarChar, l.created_by || 'wms_sync')
              .input('status', sql.Int, l.status || 0)
              .query(`
                INSERT INTO ${BC_LINE_TABLE} (
                  [Production Order No_],
                  [Line No_],
                  [Item No_],
                  [Quantity],
                  [UOM],
                  [Location Code],
                  [Bin Code],
                  [EntryType],
                  [Date Time],
                  [User],
                  [Status],
                  [Error],
                  [Error Message]
                )
                SELECT
                  @no, @line, @item, @qty, @uom, @loc, @bin,
                  @entry, @date, @user, @status, 0, ''
                WHERE NOT EXISTS (
                  SELECT 1
                  FROM ${BC_LINE_TABLE} WITH (UPDLOCK, HOLDLOCK)
                  WHERE [Production Order No_] = @no
                    AND [Line No_] = @line
                )
              `);

          if ((insertResult.rowsAffected?.[0] || 0) > 0) {
            linesInserted++;
            logger.info(`Inserted line ${l.production_order_no}/${l.line_no}`);
          } else {
            logger.info(`Line already exists in BC: ${l.production_order_no}/${l.line_no}`);
          }

          processedLineIds.push(l.id);
        } catch (err) {
          logger.error(`Line insert failed ${l.production_order_no}/${l.line_no}: ${err.message}`);
        }
      }
    }

    if (processedHeaderIds.length > 0) {
      await wmsPool.request().query(`
        UPDATE dbo.wms_production_header
        SET synced_to_bc_at = GETDATE()
        WHERE id IN (${processedHeaderIds.join(',')})
      `);
    }

    if (processedLineIds.length > 0) {
      await wmsPool.request().query(`
        UPDATE dbo.wms_production_line
        SET synced_to_bc_at = GETDATE()
        WHERE id IN (${processedLineIds.join(',')})
      `);
    }

    await touchBatchesPulledToBc(wmsPool, allBatchIds);

    for (const { logId } of headerLogIds) {
      await finishSyncLog(wmsPool, logId, headersInserted, 1, null);
    }
    for (const { logId } of lineLogIds) {
      await finishSyncLog(wmsPool, logId, linesInserted, 1, null);
    }

    logger.info(
      `Orders processed: ${orderNos.length}, headers inserted: ${headersInserted}, lines inserted: ${linesInserted}`
    );
    return { headersInserted, linesInserted, ordersProcessed: orderNos.length };
  } catch (err) {
    await updateBatchError(wmsPool, allBatchIds, err.message);

    for (const { logId } of headerLogIds) {
      await finishSyncLog(wmsPool, logId, headersInserted, 2, err.message);
    }
    for (const { logId } of lineLogIds) {
      await finishSyncLog(wmsPool, logId, linesInserted, 2, err.message);
    }

    throw err;
  }
};

export const runSync = async () => {
  let wmsPool;
  let bcPool;

  try {
    logger.info('Starting BC sync...');

    wmsPool = await connectWms();
    bcPool = await connectBc();

    let totalHeaders = 0;
    let totalLines = 0;

    while (true) {
      const { headersInserted, linesInserted, ordersProcessed } = await syncOrders(wmsPool, bcPool);
      totalHeaders += headersInserted;
      totalLines += linesInserted;
      if (ordersProcessed === 0) break;
    }

    logger.info(`BC sync complete. Headers inserted: ${totalHeaders}, Lines inserted: ${totalLines}`);
  } catch (err) {
    logger.error(`BC sync failed: ${err.message}`);
    throw err;
  } finally {
    if (wmsPool) {
      try {
        await wmsPool.close();
      } catch (err) {
        logger.error(`Failed to close WMS pool: ${err.message}`);
      }
    }

    if (bcPool) {
      try {
        await bcPool.close();
      } catch (err) {
        logger.error(`Failed to close BC pool: ${err.message}`);
      }
    }
  }
};



/**
 * Unmark synced records from a given production date onwards
 * This clears synced_to_bc_at so they can be retransmitted to BC
 *
 * @param {string} fromDate - format: YYYY-MM-DD
 * @param {object} options
 * @param {boolean} options.headersOnly
 * @param {boolean} options.linesOnly
 * @returns {Promise<{headersReset:number, linesReset:number}>}
 */
export const unmarkSyncedFromDate = async (
  fromDate,
  { headersOnly = false, linesOnly = false } = {}
) => {
  let wmsPool;

  try {
    logger.info(`Unmark sync from date ${fromDate}...`);

    wmsPool = await connectWms();

    let headersReset = 0;
    let linesReset = 0;

    if (!linesOnly) {
      const headerResult = await wmsPool.request()
        .input('fromDate', sql.Date, fromDate)
        .query(`
          UPDATE dbo.wms_production_header
          SET synced_to_bc_at = NULL
          WHERE production_date >= @fromDate
            AND synced_to_bc_at IS NOT NULL
        `);

      headersReset = headerResult.rowsAffected?.[0] || 0;
    }

    if (!headersOnly) {
      const lineResult = await wmsPool.request()
        .input('fromDate', sql.Date, fromDate)
        .query(`
          UPDATE dbo.wms_production_line
          SET synced_to_bc_at = NULL
          WHERE production_date >= @fromDate
            AND synced_to_bc_at IS NOT NULL
        `);

      linesReset = lineResult.rowsAffected?.[0] || 0;
    }

    logger.info(
      `Unmark complete. Headers reset: ${headersReset}, Lines reset: ${linesReset}`
    );

    return { headersReset, linesReset };
  } catch (err) {
    logger.error(`Unmark sync failed: ${err.message}`);
    throw err;
  } finally {
    if (wmsPool) {
      try {
        await wmsPool.close();
      } catch (err) {
        logger.error(`Failed to close WMS pool: ${err.message}`);
      }
    }
  }
};






const startSyncLog = async (wmsPool, batchId, syncType, orderType) => {
  const result = await wmsPool.request()
    .input('batchId', sql.BigInt, batchId)
    .input('syncType', sql.NVarChar, syncType)
    .input('orderType', sql.NVarChar, orderType)
    .input('recordsSynced', sql.Int, 0)
    .input('syncStartedAt', sql.DateTime, new Date())
    .input('status', sql.TinyInt, 0)
    .query(`
      INSERT INTO dbo.wms_bc_sync_log (
        batch_id,
        sync_type,
        order_type,
        records_synced,
        sync_started_at,
        status
      )
      OUTPUT INSERTED.id
      VALUES (
        @batchId,
        @syncType,
        @orderType,
        @recordsSynced,
        @syncStartedAt,
        @status
      )
    `);

  return result.recordset[0].id;
};

const finishSyncLog = async (wmsPool, logId, recordsSynced, status = 1, errorMessage = null) => {
  await wmsPool.request()
    .input('logId', sql.BigInt, logId)
    .input('recordsSynced', sql.Int, recordsSynced)
    .input('syncCompletedAt', sql.DateTime, new Date())
    .input('status', sql.TinyInt, status)
    .input('errorMessage', sql.NVarChar(sql.MAX), errorMessage)
    .query(`
      UPDATE dbo.wms_bc_sync_log
      SET
        records_synced = @recordsSynced,
        sync_completed_at = @syncCompletedAt,
        status = @status,
        error_message = @errorMessage
      WHERE id = @logId
    `);
};

const touchBatchesPulledToBc = async (wmsPool, batchIds) => {
  if (!batchIds.length) return 0;

  const uniqueIds = [...new Set(batchIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const result = await wmsPool.request().query(`
    UPDATE dbo.wms_sync_batch
    SET pulled_to_bc_at = GETDATE()
    WHERE batch_id IN (${uniqueIds.join(',')})
  `);

  return result.rowsAffected?.[0] || 0;
};

const updateBatchError = async (wmsPool, batchIds, errorMessage) => {
  if (!batchIds.length) return 0;

  const uniqueIds = [...new Set(batchIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const safeMessage = String(errorMessage || '').replace(/'/g, "''");

  const result = await wmsPool.request().query(`
    UPDATE dbo.wms_sync_batch
    SET error_message = '${safeMessage}'
    WHERE batch_id IN (${uniqueIds.join(',')})
  `);

  return result.rowsAffected?.[0] || 0;
};
