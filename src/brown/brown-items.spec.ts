// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { brownSize, currentItemPrice, isItemsResponse, parseBrownItems, parseBrownMenu } from './brown.service';

const T = '2026-12-25';
/** One itemPrices row (the price group's price, VAT included) */
const ip = (price: number, startingDate = '2025-01-01', endingDate = '0001-01-01') => ({ sourceNo: 'ALL', unitPrice: price, unitPriceInclVAT: price, startingDate, endingDate });

// Shaped like BROWN's items response (fields the parser does not read are left out)
const sub = (description: string, codes: { description: string; triggerCode?: string; totalAmount?: number }[]) => ({
  description, infocodePrompt: 'Select FOOD', infocodeSubCodes: codes.map((c) => ({ triggerCode: '', totalAmount: 0, ...c })),
});
const response = {
  '@odata.count': 4,
  value: [
    { number: 'FF-0715-1S', displayName: 'Signature Braised Rib Noodle-Small', displayName2: 'Signature Braised Rib Noodle', itemCategoryCode: 'FOOD', blocked: false, unitRedeem: 83, unitPrice: 9.99,
      itemPrices: [ip(5.05, '2026-01-14', '2026-12-16'), ip(5.300000000000001, '2026-12-16')], itemModifiers: [] },
    { number: 'FF-0686-1S', displayName: 'PV-Beef Tunny Sandwich-Small', itemCategoryCode: 'FOOD', blocked: false, unitRedeem: 83, unitPrice: 5.2, storeGroup: 'ALL', itemPrices: [ip(5.2)],
      itemModifiers: [{ itemSubModifiers: [
        sub('Modify', [{ description: 'WholeWheat Hotdog' }, { description: 'Panini Bread\n' }]),
        sub('Extra', [{ description: 'Extra French Fried', triggerCode: 'IR-00311', totalAmount: 1 }, { description: 'Extra Sliced Beef', triggerCode: 'SK-00063', totalAmount: 0.95 }]),
      ] }] },
    { number: 'FF-0701-1S', displayName: 'Salmon Ktiss Rice-Small', itemCategoryCode: 'FOOD', blocked: true, unitRedeem: 97, unitPrice: 6.8, itemPrices: [ip(6.8)],
      itemModifiers: [{ itemSubModifiers: [sub('Modifier', [{ description: 'Boiled Egg' }])] }] },
    { number: '', displayName: 'no number', unitPrice: 1, itemPrices: [ip(1)] },
    // no itemPrices: not sold in this price group
    { number: 'FF-0999-1S', displayName: 'Not Here-Small', itemCategoryCode: 'FOOD', unitPrice: 4, itemPrices: [], itemModifiers: [] },
  ],
};

describe('BROWN items response', () => {
  it('is told apart from list_item_menu_full', () => {
    expect(isItemsResponse(response)).toBe(true);
    expect(isItemsResponse({ code: '100', result: { groups: [] } })).toBe(false);
    expect(() => parseBrownMenu(response)).toThrow();
  });

  it('makes one product per item number at its itemPrices unitPriceInclVAT (rounded)', () => {
    const items = parseBrownItems(response, T);
    expect(items.map((i) => i.sku)).toEqual(['FF-0715-1S', 'FF-0686-1S', 'FF-0701-1S', 'FF-0999-1S']);
    expect(items.filter((i) => i.notSold).map((i) => i.sku)).toEqual(['FF-0999-1S']);
    const noodle = items[0];
    expect(noodle).toMatchObject({ name: 'Signature Braised Rib Noodle-Small', category: 'FOOD', group: null, price: 5.3, sizes: [], active: true, keepCategory: true, redeemOnly: true });
    expect(noodle.points).toEqual([{ size: '', earn: 0, redeem: 83 }]);
    expect(noodle.hasDetail).toBe(true);
    expect(noodle.modifiers).toEqual([]);
    expect(noodle.addons).toEqual([]);
  });

  it('turns sub-modifiers into free choices and paid extras', () => {
    const beef = parseBrownItems(response, T)[1];
    expect(beef.modifiers).toEqual([{ group: 'Modify', options: [{ name: 'WholeWheat Hotdog', code: null }, { name: 'Panini Bread', code: null }] }]);
    expect(beef.addons).toEqual([{ group: 'Extra', options: [{ name: 'Extra French Fried', price: 1, code: 'IR-00311' }, { name: 'Extra Sliced Beef', price: 0.95, code: 'SK-00063' }] }]);
  });

  it('makes blocked items inactive and treats Modifier as Modify', () => {
    const salmon = parseBrownItems(response, T)[2];
    expect(salmon.active).toBe(false);
    expect(salmon.modifiers[0].group).toBe('Modify');
  });

  it('reads the size and base code from the item number (1S Small, 2S Medium, 3S Large)', () => {
    expect(brownSize('FD-0836-1S', 'Pidor Coffee Frappe-Small')).toEqual({ baseCode: 'FD-0836', baseName: 'Pidor Coffee Frappe', sizeName: 'Small' });
    expect(brownSize('FD-0836-2S', 'Pidor Coffee Frappe-Medium')).toEqual({ baseCode: 'FD-0836', baseName: 'Pidor Coffee Frappe', sizeName: 'Medium' });
    expect(brownSize('FD-0836-3S', 'Pidor Coffee Frappe - Large ')).toEqual({ baseCode: 'FD-0836', baseName: 'Pidor Coffee Frappe', sizeName: 'Large' });
    // a name without a size word keeps its name; numbers without a size code are not grouped
    expect(brownSize('FF-0621-1S', 'PV-Roasted Steak Sandwich')).toEqual({ baseCode: 'FF-0621', baseName: 'PV-Roasted Steak Sandwich', sizeName: 'Small' });
    expect(brownSize('ITM0000000010', 'aa')).toEqual({ baseCode: null, baseName: null, sizeName: null });
  });

  it('gives the sizes of one drink one tile name, even when their names differ', () => {
    const items = parseBrownItems({
      value: [
        { number: 'FE-0110-1S', displayName: 'Tnaot Latte-Small', itemPrices: [ip(3)], lastModifiedDateTime: '2026-01-01T00:00:00Z', itemModifiers: [] },
        { number: 'FE-0110-2S', displayName: 'Tnaot Latte-Meduim', itemPrices: [ip(3.5)], lastModifiedDateTime: '2026-01-02T00:00:00Z', itemModifiers: [] },
        { number: 'FD-0711-1S', displayName: 'Testing Drink-Small', itemPrices: [ip(3)], lastModifiedDateTime: '2026-01-01T00:00:00Z', itemModifiers: [] },
        { number: 'FD-0711-2S', displayName: 'Memory of Hongkong-Medium', itemPrices: [ip(3.5)], lastModifiedDateTime: '2026-06-01T00:00:00Z', itemModifiers: [] },
      ],
    });
    const by = Object.fromEntries(items.map((i) => [i.sku, i]));
    expect([by['FE-0110-1S'].baseName, by['FE-0110-2S'].baseName, by['FE-0110-2S'].sizeName]).toEqual(['Tnaot Latte', 'Tnaot Latte', 'Medium']);
    // a tie: the most recently changed size's name
    expect([by['FD-0711-1S'].baseName, by['FD-0711-2S'].baseName]).toEqual(['Memory of Hongkong', 'Memory of Hongkong']);
    // the product keeps BROWN's full name; only the tile uses the base name
    expect(by['FD-0711-1S'].name).toBe('Testing Drink-Small');
  });

  it('takes the price from the itemPrices row in effect today (unitPriceInclVAT)', () => {
    const rows = [ip(5.05, '2026-01-14', '2026-12-16'), ip(5.3, '2026-12-16')];
    expect(currentItemPrice(rows, '2026-12-25')).toBe(5.3);
    expect(currentItemPrice(rows, '2026-06-01')).toBe(5.05);
    expect(currentItemPrice([{ ...ip(4), unitPrice: 3.64, unitPriceInclVAT: 4 }], T)).toBe(4);
    // none, only an expired row, or only a future one: not sold in this price group
    expect(currentItemPrice([], T)).toBeNull();
    expect(currentItemPrice(undefined, T)).toBeNull();
    expect(currentItemPrice([ip(3, '2025-01-01', '2025-12-31')], T)).toBeNull();
    expect(currentItemPrice([ip(3, '2027-02-01')], T)).toBeNull();
  });
});
