import { gaugeSegments } from '../lib/dashboard-tiles'

describe('gaugeSegments', () => {
  test('splits the dial into its bands in order, the last running to max', () => {
    expect(gaugeSegments(0, 100, [{ upTo: null, tone: 'success' }, { upTo: 25, tone: 'error' }, { upTo: 60, tone: 'warning' }])).toEqual([
      { from: 0, to: 0.25, upTo: 25, tone: 'error' },
      { from: 0.25, to: 0.6, upTo: 60, tone: 'warning' },
      { from: 0.6, to: 1, upTo: 100, tone: 'success' },
    ])
  })

  test('clamps bands to the range and fills an uncovered end with neutral', () => {
    expect(gaugeSegments(0, 100, [{ upTo: -10, tone: 'error' }, { upTo: 40, tone: 'warning' }])).toEqual([
      { from: 0, to: 0.4, upTo: 40, tone: 'warning' },
      { from: 0.4, to: 1, upTo: 100, tone: 'neutral' },
    ])
    expect(gaugeSegments(0, 100, [{ upTo: 500, tone: 'success' }, { upTo: null, tone: 'error' }])).toEqual([
      { from: 0, to: 1, upTo: 100, tone: 'success' },
    ])
  })

  test('without bands the dial is one neutral segment; an empty range has none', () => {
    expect(gaugeSegments(10, 20, undefined)).toEqual([{ from: 0, to: 1, upTo: 20, tone: 'neutral' }])
    expect(gaugeSegments(5, 5, [{ upTo: null, tone: 'success' }])).toEqual([])
  })
})
