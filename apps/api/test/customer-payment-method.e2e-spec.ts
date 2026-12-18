import { CustomerPaymentsService } from '../src/modules/customer-payments/customer-payments.service';
import { SyncService } from '../src/modules/sync/sync.service';

describe('credit payment method correction', () => {
  it('changes only the method of the selected sale balance payment', async () => {
    const service = new CustomerPaymentsService();
    await service.post('tenant-a', {
      payment_id: 'payment-one',
      sale_id: 'sale-one',
      customer_id: 'customer-one',
      method: 'CASH',
      amount: 125
    });
    await service.post('tenant-a', {
      payment_id: 'payment-two',
      sale_id: 'sale-one',
      customer_id: 'customer-one',
      method: 'CASH',
      amount: 50
    });

    await expect(service.updateMethod('tenant-b', 'payment-one', 'CARD')).rejects.toThrow('Credit payment not found');
    await expect(service.updateMethod('tenant-a', 'payment-one', 'BANK')).rejects.toThrow('Choose Cash, Card, or E-Wallet');
    const result = await service.updateMethod('tenant-a', 'payment-one', 'E_WALLET');
    const rows = await service.list('tenant-a');

    expect(result).toMatchObject({ payment_id: 'payment-one', previous_method: 'CASH', method: 'E_WALLET' });
    expect(rows.find((row) => row.payment_id === 'payment-one')).toMatchObject({ method: 'E_WALLET', amount: 125 });
    expect(rows.find((row) => row.payment_id === 'payment-two')).toMatchObject({ method: 'CASH', amount: 50 });
  });

  it('applies an offline method correction when the outbox syncs', async () => {
    const payments = new CustomerPaymentsService();
    await payments.post('tenant-a', {
      payment_id: 'offline-payment',
      sale_id: 'sale-one',
      customer_id: 'customer-one',
      method: 'CASH',
      amount: 80
    });
    const sync = new SyncService(undefined, payments);
    const request = {
      device_id: 'cashier-device',
      outbox_items: [{
        id: 'method-change-one',
        entity: 'customer_payment',
        action: 'update',
        payload: { payment_id: 'offline-payment', sale_id: 'sale-one', method: 'CARD' },
        idempotency_key: 'method-change-one',
        created_at: new Date().toISOString()
      }]
    };
    const result = await sync.push('tenant-a', request);
    expect(result.accepted).toContain('method-change-one');
    expect((await payments.list('tenant-a')).find((row) => row.payment_id === 'offline-payment'))
      .toMatchObject({ method: 'CARD', amount: 80 });
  });
});
