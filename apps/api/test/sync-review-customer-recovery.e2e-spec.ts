import { SyncService } from '../src/modules/sync/sync.service';

describe('SyncService review and customer recovery', () => {
  it('retries a saved missing-customer rejection after customer mapping can be repaired', () => {
    const service = new SyncService();
    const canRetry = (service as unknown as {
      shouldBypassStaleSyncRejection: (payload: Record<string, unknown>, response: unknown) => boolean;
    }).shouldBypassStaleSyncRejection(
      { customer_id: 'customer-local-1' },
      { status: 'rejected', reason: 'Customer customer-local-1 not found' }
    );

    expect(canRetry).toBe(true);
  });

  it('keeps the deduplicated review after the API service restarts', async () => {
    let stored: Record<string, any> | null = null;
    const syncReview = {
      upsert: async (args: Record<string, any>) => {
        const now = new Date();
        if (!stored) {
          stored = {
            id: 'review-persisted-1',
            companyId: args.create.companyId,
            outboxId: args.create.outboxId,
            entity: args.create.entity,
            reason: args.create.reason,
            payload: args.create.payload,
            status: 'OPEN',
            attemptCount: 1,
            lastAttemptAt: now,
            createdAt: now,
            resolvedAt: null
          };
        } else {
          stored = {
            ...stored,
            ...args.update,
            attemptCount: Number(stored.attemptCount) + 1,
            lastAttemptAt: now,
            resolvedAt: null
          };
        }
        return stored;
      },
      findFirst: async (args: Record<string, any>) => {
        if (!stored) return null;
        return Object.entries(args.where ?? {}).every(([key, value]) => stored?.[key] === value)
          ? stored
          : null;
      },
      findMany: async (args: Record<string, any>) => {
        if (!stored) return [];
        return Object.entries(args.where ?? {}).every(([key, value]) => stored?.[key] === value)
          ? [stored]
          : [];
      },
      update: async (args: Record<string, any>) => {
        stored = { ...stored, ...args.data };
        return stored;
      }
    };
    const tenantRouter = {
      forCompany: async () => ({ client: { syncReview } })
    };
    const request = {
      device_id: 'desktop-1',
      outbox_items: [{
        id: 'outbox-persisted-transfer',
        entity: 'transfer',
        action: 'create',
        payload: { force_conflict: true },
        idempotency_key: 'idem-persisted-transfer',
        created_at: '2026-12-23T00:00:00.000Z'
      }]
    };

    const beforeRestart = new SyncService(
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, tenantRouter as never
    );
    const first = await beforeRestart.push('company-1', request);
    const afterRestart = new SyncService(
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, tenantRouter as never
    );
    const second = await afterRestart.push('company-1', request);

    expect(second.rejected[0].review_id).toBe(first.rejected[0].review_id);
    expect(await afterRestart.listReviews('company-1', { status: 'OPEN' })).toEqual([
      expect.objectContaining({ id: 'review-persisted-1', attempt_count: 2 })
    ]);
  });

  it('keeps one open review when the same outbox item is rejected repeatedly', async () => {
    const service = new SyncService();
    const request = {
      device_id: 'desktop-1',
      outbox_items: [{
        id: 'outbox-transfer-1',
        entity: 'transfer',
        action: 'create',
        payload: { force_conflict: true },
        idempotency_key: 'idem-transfer-1',
        created_at: '2026-12-23T00:00:00.000Z'
      }]
    };

    const first = await service.push('company-1', request);
    const second = await service.push('company-1', request);
    const reviews = await service.listReviews('company-1', { status: 'OPEN' });

    expect(first.rejected[0].review_id).toBeDefined();
    expect(second.rejected[0].review_id).toBe(first.rejected[0].review_id);
    expect(reviews).toHaveLength(1);
  });

  it('automatically closes the review after the outbox item is accepted', async () => {
    const service = new SyncService();
    const rejectedItem = {
      id: 'outbox-transfer-recovered',
      entity: 'sync_probe',
      action: 'create',
      payload: { force_conflict: true },
      idempotency_key: 'idem-transfer-recovered',
      created_at: '2026-12-23T00:00:00.000Z'
    };

    await service.push('company-1', { device_id: 'desktop-1', outbox_items: [rejectedItem] });
    await service.push('company-1', {
      device_id: 'desktop-1',
      outbox_items: [{ ...rejectedItem, payload: {} }]
    });

    expect(await service.listReviews('company-1', { status: 'OPEN' })).toHaveLength(0);
    expect(await service.listReviews('company-1', { status: 'RESOLVED' })).toEqual([
      expect.objectContaining({
        outbox_id: 'outbox-transfer-recovered',
        status: 'RESOLVED'
      })
    ]);
  });

  it('uses a persisted offline customer mapping after the API restarts', async () => {
    const postSale = jest.fn(async () => undefined);
    const tenantRouter = {
      forCompany: async () => ({
        client: {
          syncEntityMap: {
            findMany: async () => [{
              localId: 'customer-local-1',
              serverId: 'customer-server-1',
              payload: { id: 'customer-server-1', code: 'CU-1', name: 'Customer One' },
              updatedAt: new Date('2026-12-23T00:00:00.000Z')
            }]
          }
        }
      })
    };
    const service = new SyncService(
      { post: postSale } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tenantRouter as never
    );

    await service.push('company-1', {
      device_id: 'desktop-restarted',
      outbox_items: [{
        id: 'desk-sale-1',
        entity: 'sale',
        action: 'create',
        payload: {
          id: 'desk-sale-1',
          customer_id: 'customer-local-1',
          lines: [{ product_id: 'product-1', quantity: 1, unit_price: 100 }],
          payments: [{ method: 'CASH', amount: 100 }],
          total_amount: 100
        },
        idempotency_key: 'idem-sale-1',
        created_at: '2026-12-23T00:01:00.000Z'
      }]
    });

    expect(postSale).toHaveBeenCalledWith(
      'company-1',
      expect.objectContaining({ customer_id: 'customer-server-1' }),
      undefined
    );
  });
});
