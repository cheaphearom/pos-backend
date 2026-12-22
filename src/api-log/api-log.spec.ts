// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { scrub } from './api-log';

describe('API log scrub', () => {
  it('hides BROWN sign-in fields, keys, PINs and passwords at any depth', () => {
    const out = scrub({
      dev_kid: '920210131814587895', username: 'rahim', user_access_token: 'tok', data_enc: 'enc',
      datas: { data_encryption: 'MjAy', access_token: 'abc', action: 'C' },
      customer: { pin: '1234', password: 'x', phone: '012345678' },
      headers: { 'X-API-Key': 'pos_secret', Authorization: 'Bearer y' },
    }) as any;
    expect(out.dev_kid).toBe('***');
    expect(out.username).toBe('***');
    expect(out.user_access_token).toBe('***');
    expect(out.data_enc).toBe('***');
    expect(out.datas).toEqual({ data_encryption: '***', access_token: '***', action: 'C' });
    expect(out.customer).toEqual({ pin: '***', password: '***', phone: '012345678' });
    expect(out.headers['X-API-Key']).toBe('***');
    expect(out.headers.Authorization).toBe('***');
  });

  it('keeps only the last 4 digits of card numbers, in lists too', () => {
    const out = scrub({ card_number: '6001234567891234', items: [{ cardNumber: '1111222233334444' }], payment: { card: '****1234' } }) as any;
    expect(out.card_number).toBe('****1234');
    expect(out.items[0].cardNumber).toBe('****4444');
    expect(out.payment.card).toBe('****1234');
  });

  it('leaves empty secrets and normal fields alone', () => {
    expect(scrub({ username: '', orderNo: 'BRN-1', total: 5.06, foods: [{ foodcode: 'CF-001', qty: '2' }] }))
      .toEqual({ username: '', orderNo: 'BRN-1', total: 5.06, foods: [{ foodcode: 'CF-001', qty: '2' }] });
  });
});
