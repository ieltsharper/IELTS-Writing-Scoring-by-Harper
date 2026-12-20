import { describe, expect, it } from 'vitest';
import {
  formatComponentBand,
  isValidBand,
  overallBand,
  parseBandInput,
  roundBand,
} from '../../shared/band';

describe('component band display and input', () => {
  it.each([
    [6, '6.0'],
    [6.5, '7.0-'],
    [5.5, '6.0-'],
    [0.5, '1.0-'],
    [8.5, '9.0-'],
    [9, '9.0'],
    [0, '0.0'],
  ])('shows %s as %s', (value, text) => {
    expect(formatComponentBand(value)).toBe(text);
  });

  it('shows a dash when there is no score', () => {
    expect(formatComponentBand(null)).toBe('–');
    expect(formatComponentBand(undefined)).toBe('–');
  });

  it.each([
    ['7', 7],
    ['7.0', 7],
    ['6.5', 6.5],
    ['7-', 6.5],
    ['7.0-', 6.5],
    [' 7 - ', 6.5],
    ['7\u2212', 6.5],
    ['6+', 6.5],
    ['6,5', 6.5],
    ['', null],
    ['  ', null],
  ])('reads %j as %s', (text, value) => {
    expect(parseBandInput(text)).toEqual({ ok: true, value });
  });

  it.each(['7.3', '10', '9.5', '9+', '0-', '6.5-', 'abc', '--', '-7', '7--'])(
    'rejects %j',
    (text) => {
      expect(parseBandInput(text)).toEqual({ ok: false });
    },
  );

  it('round-trips every half band', () => {
    for (let i = 0; i <= 18; i++) {
      const v = i / 2;
      expect(parseBandInput(formatComponentBand(v))).toEqual({ ok: true, value: v });
    }
  });
});

describe('band rounding (acceptance check)', () => {
  it.each([
    [6.125, 6.0],
    [6.25, 6.5],
    [6.375, 6.5],
    [6.5, 6.5],
    [6.625, 6.5],
    [6.75, 7.0],
    [6.875, 7.0],
    [6.0, 6.0],
    [0, 0],
    [8.875, 9],
    [9, 9],
  ])('%s → %s', (avg, expected) => {
    expect(roundBand(avg)).toBe(expected);
  });

  it('computes the overall band from four criteria', () => {
    expect(overallBand([6, 6, 6, 6.5])).toBe(6.0); // 6.125
    expect(overallBand([6, 6, 6.5, 6.5])).toBe(6.5); // 6.25
    expect(overallBand([6.5, 6.5, 6.5, 7])).toBe(6.5); // 6.625
    expect(overallBand([6.5, 7, 7, 6.5])).toBe(7.0); // 6.75
    expect(overallBand([7, 7, 7, 6.5])).toBe(7.0); // 6.875
  });

  it('rejects invalid criterion scores', () => {
    expect(() => overallBand([6, 6, 6])).toThrow();
    expect(() => overallBand([6, 6, 6, 6.3])).toThrow();
    expect(() => overallBand([6, 6, 6, 9.5])).toThrow();
  });

  it('validates bands', () => {
    expect(isValidBand(0)).toBe(true);
    expect(isValidBand(9)).toBe(true);
    expect(isValidBand(5.5)).toBe(true);
    expect(isValidBand(5.25)).toBe(false);
    expect(isValidBand(-0.5)).toBe(false);
    expect(isValidBand('6')).toBe(false);
    expect(isValidBand(NaN)).toBe(false);
  });
});
