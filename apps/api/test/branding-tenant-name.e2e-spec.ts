import { BrandingService } from '../src/modules/branding/branding.service';

describe('Branding tenant name', () => {
  function createService(storedName: string) {
    const upsert = jest.fn(async (_args: { create: { companyName: string } }) => ({
      companyName: storedName,
      companyLogo: null,
      logoLight: null,
      logoDark: null,
      receiptLogo: null,
      primaryColor: '#0B3C5D',
      secondaryColor: '#328CC1',
      receiptFooterText: '',
      invoiceNumberFormat: '{BRANCH}-{YYYY}-{SEQ}',
      officialNumberFormat: 'OR-{YYYY}-{SEQ}',
      updatedAt: new Date('2026-12-12T00:00:00.000Z')
    }));
    const service = new BrandingService(
      { company: { findUnique: jest.fn(async () => ({ name: 'Phoenix LPG' })) } } as never,
      { getCompanyId: jest.fn(async () => 'phoenix-company') } as never,
      { forCompany: jest.fn(async () => ({
        mode: 'DEDICATED_DB',
        client: { brandingConfig: { upsert } }
      })) } as never
    );
    return { service, upsert };
  }

  it('shows the tenant name when branding still has the seeded demo placeholder', async () => {
    const { service, upsert } = createService('VPOS Demo LPG Co.');
    const config = await service.getConfig();

    expect(config.tenantName).toBe('Phoenix LPG');
    expect(config.companyName).toBe('Phoenix LPG');
    expect(upsert.mock.calls[0][0].create.companyName).toBe('Phoenix LPG');
  });

  it('keeps an intentional branding name while identifying the tenant separately', async () => {
    const { service } = createService('Phoenix Gas Trading');
    const config = await service.getConfig();

    expect(config.tenantName).toBe('Phoenix LPG');
    expect(config.companyName).toBe('Phoenix Gas Trading');
  });
});
