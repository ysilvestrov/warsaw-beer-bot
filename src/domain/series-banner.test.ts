import { seriesBannerBrand } from './series-banner';

describe('#732 seriesBannerBrand', () => {
  // The four spellings seen on taps (spec П4) and the two orphan rows of #732.
  test.each([
    ['Pinta Miesiaca Pazdziernik Brewery'],
    ['PINTA Miesiaca Listopad Brewery'],
    ['PINTA Miesiaca Brewery'],
    ['Pinta Miesiaca Brewery'],
    ['Pinta Miesiaca Grudzień 2026 Brewery'],
    ['Pinta Miesiąca Październik'],
    ['pinta  miesiaca   browar'],
    ['Pinta Miesiaca'],
  ])('%s → PINTA', (brewery) => {
    expect(seriesBannerBrand(brewery)).toBe('PINTA');
  });

  test.each([
    ['PINTA'],
    ['Pinta Brewery'],
    ['Ponta Pinta'],
    ['Browar Zakładowy'],
    [''],
    ['   '],
    ['Miesiaca Brewery'],
    ['Pinta Miesiaca Listopad Hop Brewery'],
    ['Pinta Miesiaca Lipcowa Brewery'],
    ['Other Pinta Miesiaca Brewery'],
    ['Pinta Miesiaca 26 Brewery'],
  ])('%s → null', (brewery) => {
    expect(seriesBannerBrand(brewery)).toBeNull();
  });
});
