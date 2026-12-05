import { eventRoutingKey } from '@ph/platform/events';
import { describe, expect, it } from 'vitest';
import { PROJECTED_EVENTS } from './projections.js';

describe('admitcard.events bindings', () => {
  it('match the routing keys the producers publish with', () => {
    const published = [
      { producer: 'application', type: 'ApplicationSubmitted', schemaVersion: '1.0' },
      { producer: 'application', type: 'ApplicationCorrected', schemaVersion: '1.0' },
      { producer: 'application', type: 'CandidatePhotoChanged', schemaVersion: '1.0' },
      { producer: 'allocation', type: 'AllocationChanged', schemaVersion: '1.0' },
      { producer: 'catalog', type: 'CentreShiftConfigured', schemaVersion: '1.0' },
    ];
    expect(published.map(eventRoutingKey).sort()).toEqual([...PROJECTED_EVENTS].sort());
  });
});
