import { SyncService } from '../src/modules/sync/sync.service';
import { TransfersService } from '../src/modules/transfers/transfers.service';

describe('SyncService stock shortage retries', () => {
  it.each([
    'Insufficient FULL cylinders for 50KG at sale location. Available=2, required=6',
    'Insufficient stock for 50KG at location-1',
    'Insufficient EMPTY stock for 50KG at location-1',
    'Insufficient FULL stock for 50KG at location-1'
  ])('retries a saved stock rejection: %s', (reason) => {
    const service = new SyncService();
    const canRetry = (service as unknown as {
      shouldBypassStaleSyncRejection: (payload: Record<string, unknown>, response: unknown) => boolean;
    }).shouldBypassStaleSyncRejection({ id: 'record-1' }, { status: 'rejected', reason });
    expect(canRetry).toBe(true);
  });

  it('does not retry a saved payload conflict', () => {
    const service = new SyncService();
    const canRetry = (service as unknown as {
      shouldBypassStaleSyncRejection: (payload: Record<string, unknown>, response: unknown) => boolean;
    }).shouldBypassStaleSyncRejection(
      { id: 'record-1' },
      { status: 'rejected', reason: 'Idempotency key reused with different payload' }
    );
    expect(canRetry).toBe(false);
  });

  it('posts an existing transfer after its shift closed and replaces the saved stock rejection', async () => {
    const item = {
      id: 'outbox-transfer-1',
      entity: 'transfer',
      action: 'create',
      payload: {
        id: 'transfer-1',
        source_location_id: 'location-1',
        destination_location_id: 'location-1',
        shift_id: 'shift-1',
        transfer_mode: 'SUPPLIER_RESTOCK_OUT',
        lines: [{ product_id: 'product-1', qty_full: 0, qty_empty: 9 }]
      },
      idempotency_key: 'desktop-transfer:transfer-1',
      created_at: '2026-11-06T08:01:00.000Z'
    };
    const rows = new Map<string, { requestHash: string; response: unknown }>();
    const idempotencyKey = {
      findUnique: jest.fn(async ({ where }: { where: { companyId_key: { key: string } } }) =>
        rows.get(where.companyId_key.key) ?? null),
      create: jest.fn(async ({ data }: { data: { key: string; requestHash: string; response: unknown } }) => {
        rows.set(data.key, { requestHash: data.requestHash, response: data.response });
      }),
      update: jest.fn(async ({ where, data }: {
        where: { companyId_key: { key: string } };
        data: { requestHash: string; response: unknown };
      }) => { rows.set(where.companyId_key.key, data); })
    };
    const tenantRouter = {
      forCompany: jest.fn(async () => ({
        client: {
          shift: { findFirst: jest.fn(async () => ({
            id: 'shift-1', status: 'CLOSED', userId: 'cashier-1', branchId: 'branch-1'
          })) },
          idempotencyKey
        }
      }))
    };
    const approved = { id: 'transfer-1', status: 'APPROVED' };
    const posted = { ...approved, status: 'POSTED' };
    const transferGet = jest.fn(async () => approved);
    const transferCreate = jest.fn(async () => approved);
    const transferPost = jest.fn(async () => posted);
    const service = new SyncService(
      undefined, undefined, undefined, undefined, undefined,
      { get: transferGet, create: transferCreate, post: transferPost } as never,
      undefined, undefined, tenantRouter as never
    );
    const hash = (service as unknown as { hashOutboxItem: (value: typeof item) => string })
      .hashOutboxItem(item);
    rows.set(item.idempotency_key, {
      requestHash: hash,
      response: { status: 'rejected', reason: 'Insufficient stock for 50KG at location-1' }
    });

    const result = await service.push('company-1', {
      device_id: 'desktop-1', outbox_items: [item]
    }, 'cashier-1');

    expect(result).toEqual({ accepted: [item.id], rejected: [] });
    expect(transferGet).toHaveBeenCalledWith('company-1', 'transfer-1');
    expect(transferCreate).toHaveBeenCalledTimes(1);
    expect(transferPost).toHaveBeenCalledTimes(1);
    expect(rows.get(item.idempotency_key)?.response).toEqual({ status: 'accepted' });
  });
});

describe('TransfersService closed shift replay', () => {
  const input = {
    client_transfer_id: 'transfer-1',
    source_location_id: 'location-1',
    destination_location_id: 'location-1',
    shift_id: 'shift-1',
    requested_by_user_id: 'cashier-1',
    transfer_mode: 'SUPPLIER_RESTOCK_OUT' as const,
    supplier_id: 'supplier-1',
    lines: [{ product_id: 'product-1', qty_full: 0, qty_empty: 9 }]
  };

  function setup(existing: boolean) {
    const row = {
      id: 'transfer-1',
      sourceLocationId: 'location-1',
      destinationLocationId: 'location-1',
      shiftId: 'shift-1',
      requestedByUserId: 'cashier-1',
      transferMode: 'SUPPLIER_RESTOCK_OUT',
      supplierId: 'supplier-1',
      lines: [{ product: { id: 'product-1' }, qtyFull: 0, qtyEmpty: 9 }]
    };
    const tx = {
      stockTransfer: {
        findFirst: jest.fn(async () => existing ? row : null),
        create: jest.fn()
      }
    };
    const db = { $transaction: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) };
    const service = new TransfersService();
    const internals = service as unknown as Record<string, unknown>;
    internals.resolveLocation = jest.fn(async () => ({ id: 'location-1' }));
    internals.resolveActorUser = jest.fn(async () => ({ id: 'cashier-1' }));
    internals.resolveLines = jest.fn(async () => [{
      product: { id: 'product-1', sku: '50KG' }, qty_full: 0, qty_empty: 9
    }]);
    const validateShift = jest.fn(async () => { throw new Error('Shift shift-1 is not OPEN'); });
    internals.resolveShiftForTransfer = validateShift;
    internals.mapTransferFromDb = jest.fn(() => ({ id: 'transfer-1', status: 'APPROVED' }));
    const createWithDatabase = internals.createWithDatabase as (
      binding: unknown, value: typeof input
    ) => Promise<unknown>;
    return {
      run: () => createWithDatabase.call(service, { client: db, companyId: 'company-1' }, input),
      tx,
      validateShift
    };
  }

  it('returns a matching existing transfer without checking its now closed shift', async () => {
    const { run, tx, validateShift } = setup(true);
    await expect(run()).resolves.toEqual({ id: 'transfer-1', status: 'APPROVED' });
    expect(validateShift).not.toHaveBeenCalled();
    expect(tx.stockTransfer.create).not.toHaveBeenCalled();
  });

  it('still requires an open shift for a new transfer', async () => {
    const { run, tx, validateShift } = setup(false);
    await expect(run()).rejects.toThrow('Shift shift-1 is not OPEN');
    expect(validateShift).toHaveBeenCalledTimes(1);
    expect(tx.stockTransfer.create).not.toHaveBeenCalled();
  });
});
