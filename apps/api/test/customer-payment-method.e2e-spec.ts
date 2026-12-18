import { CustomerPaymentsService } from '../src/modules/customer-payments/customer-payments.service';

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
});
