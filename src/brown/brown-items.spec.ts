// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { isItemsResponse, parseBrownItems, parseBrownMenu } from './brown.service';

// Shaped like BROWN's items response (fields the parser does not read are left out)
const sub = (description: string, codes: { description: string; triggerCode?: string; totalAmount?: number }[]) => ({
  description, infocodePrompt: 'Select FOOD', infocodeSubCodes: codes.map((c) => ({ triggerCode: '', totalAmount: 0, ...c })),
});
const response = {
  '@odata.count': 4,
  value: [
    { number: 'FF-0715-1S', displayName: 'Signature Braised Rib Noodle-Small', displayName2: 'Signature Braised Rib Noodle', itemCategoryCode: 'FOOD', blocked: false, unitRedeem: 83, unitPrice: 5.300000000000001,
      itemPrices: [{ sourceNo: 'DP', unitPrice: 5.4, startingDate: '2026-12-16', endingDate: '0001-01-01' }], itemModifiers: [] },
    { number: 'FF-0686-1S', displayName: 'PV-Beef Tunny Sandwich-Small', itemCategoryCode: 'FOOD', blocked: false, unitRedeem: 83, unitPrice: 5.2, storeGroup: 'ALL',
      itemModifiers: [{ itemSubModifiers: [
        sub('Modify', [{ description: 'WholeWheat Hotdog' }, { description: 'Panini Bread\n' }]),
        sub('Extra', [{ description: 'Extra French Fried', triggerCode: 'IR-00311', totalAmount: 1 }, { description: 'Extra Sliced Beef', triggerCode: 'SK-00063', totalAmount: 0.95 }]),
      ] }] },
    { number: 'FF-0701-1S', displayName: 'Salmon Ktiss Rice-Small', itemCategoryCode: 'FOOD', blocked: true, unitRedeem: 97, unitPrice: 6.8,
      itemModifiers: [{ itemSubModifiers: [sub('Modifier', [{ description: 'Boiled Egg' }])] }] },
    { number: '', displayName: 'no number', unitPrice: 1 },
  ],
};

describe('BROWN items response', () => {
  it('is told apart from list_item_menu_full', () => {
    expect(isItemsResponse(response)).toBe(true);
    expect(isItemsResponse({ code: '100', result: { groups: [] } })).toBe(false);
    expect(() => parseBrownMenu(response)).toThrow();
  });

  it('makes one product per item number with the rounded unitPrice', () => {
    const items = parseBrownItems(response);
    expect(items.map((i) => i.sku)).toEqual(['FF-0715-1S', 'FF-0686-1S', 'FF-0701-1S']);
    const noodle = items[0];
    expect(noodle).toMatchObject({ name: 'Signature Braised Rib Noodle-Small', category: 'FOOD', group: null, price: 5.3, sizes: [], active: true, keepCategory: true, redeemOnly: true });
    expect(noodle.points).toEqual([{ size: '', earn: 0, redeem: 83 }]);
    expect(noodle.hasDetail).toBe(true);
    expect(noodle.modifiers).toEqual([]);
    expect(noodle.addons).toEqual([]);
  });

  it('turns sub-modifiers into free choices and paid extras', () => {
    const beef = parseBrownItems(response)[1];
    expect(beef.modifiers).toEqual([{ group: 'Modify', options: [{ name: 'WholeWheat Hotdog', code: null }, { name: 'Panini Bread', code: null }] }]);
    expect(beef.addons).toEqual([{ group: 'Extra', options: [{ name: 'Extra French Fried', price: 1, code: 'IR-00311' }, { name: 'Extra Sliced Beef', price: 0.95, code: 'SK-00063' }] }]);
  });

  it('makes blocked items inactive and treats Modifier as Modify', () => {
    const salmon = parseBrownItems(response)[2];
    expect(salmon.active).toBe(false);
    expect(salmon.modifiers[0].group).toBe('Modify');
  });
});
