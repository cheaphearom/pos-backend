// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { cleanAddress, parseBrownStores, storesRequestBody } from './brown-stores';

describe('BROWN store sync', () => {
  const dto = { devKid: '920210131814587895', username: ' Rahim ', dataEnc: 'ENC==', action: '' };

  it('sends data_encryption and action inside datas to the Client_API address', () => {
    expect(storesRequestBody(new URL('https://dev.brown.com.kh/Client_API/V7/brownpos_stores_sync/'), dto)).toEqual({
      dev_kid: '920210131814587895', username: 'Rahim', datas: { data_encryption: 'ENC==', action: 'C' },
    });
  });

  it('sends the flat body to an API_V17 address', () => {
    expect(storesRequestBody(new URL('http://192.168.1.157/API_V17/brownpos_stores_sync/'), { ...dto, action: 'C' })).toEqual({
      dev_kid: '920210131814587895', username: 'Rahim', data_enc: 'ENC==', action: 'C',
    });
  });

  it('reads result as a plain list or as result.items', () => {
    const item = { idoutlet: 'B17', zone_id: '0', name: 'BROWN HQ', phone: '023 214 089', address: '#25 st. 57,  _,  Cambodia', status: '2', bc_outlet_no: 'BTest' };
    const a = parseBrownStores({ code: '100', name: 'Success', description: 'C31', result: [item] });
    const b = parseBrownStores({ code: '100', result: { items: [item] } });
    expect(a).toEqual(b);
    expect(a[0]).toMatchObject({ id: 'B17', code: 'BTEST', zone: null, active: false, address: '#25 st. 57, Cambodia' });
  });

  it('cleans addresses with empty and _ parts', () => {
    expect(cleanAddress(',   ,   ,   ,   ,')).toBeNull();
    expect(cleanAddress('Nº 07,     Street 735 corner 726,     , , ,  Cambodia')).toBe('Nº 07, Street 735 corner 726, Cambodia');
  });

  it('shows the BROWN error', () => {
    expect(() => parseBrownStores({ code: '201', name: 'Invalid', description: 'data_encryption' })).toThrow(/code 201: Invalid data_encryption/);
  });
});
