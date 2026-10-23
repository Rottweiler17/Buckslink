import type { InstrumentSpecification } from '../../../packages/contracts/src/risk.js';

export const DEFAULT_INSTRUMENTS: Record<string, InstrumentSpecification> = {
  XAUUSD: {
    symbol: 'XAUUSD',
    quoteCurrency: 'USD',
    contractSize: 100,
    pipSize: 0.1,
    pipValuePerStandardLot: 10,
    minLotSize: 0.01,
    maxLotSize: 50.0,
    lotStep: 0.01,
  },
  EURUSD: {
    symbol: 'EURUSD',
    quoteCurrency: 'USD',
    contractSize: 100000,
    pipSize: 0.0001,
    pipValuePerStandardLot: 10,
    minLotSize: 0.01,
    maxLotSize: 50.0,
    lotStep: 0.01,
  },
  GBPUSD: {
    symbol: 'GBPUSD',
    quoteCurrency: 'USD',
    contractSize: 100000,
    pipSize: 0.0001,
    pipValuePerStandardLot: 10,
    minLotSize: 0.01,
    maxLotSize: 50.0,
    lotStep: 0.01,
  },
  US30: {
    symbol: 'US30',
    quoteCurrency: 'USD',
    contractSize: 1,
    pipSize: 1.0,
    pipValuePerStandardLot: 1,
    minLotSize: 0.01,
    maxLotSize: 50.0,
    lotStep: 0.01,
  },
  BTCUSD: {
    symbol: 'BTCUSD',
    quoteCurrency: 'USD',
    contractSize: 1,
    pipSize: 1.0,
    pipValuePerStandardLot: 1,
    minLotSize: 0.01,
    maxLotSize: 10.0,
    lotStep: 0.01,
  },
};

export function getInstrumentSpecification(symbol: string): InstrumentSpecification | undefined {
  const norm = symbol.toUpperCase();
  if (norm === 'GOLD') return DEFAULT_INSTRUMENTS.XAUUSD;
  return DEFAULT_INSTRUMENTS[norm];
}
