import { describe, expect, it } from 'vitest';
import { standardFailure } from '../_action_problem';

describe('standardFailure', () => {
  it('answers a code the relay or target instance sent that this route does not know with 502', () => {
    expect(standardFailure('TARGET_INSTANCE_ERROR')).toEqual({ status: 502, error: 'TARGET_INSTANCE_ERROR' });
    expect(standardFailure('PEER_SIGNATURE_INVALID')).toEqual({ status: 502, error: 'PEER_SIGNATURE_INVALID' });
  });

  it('keeps the known refusals of an action at 422', () => {
    for (const code of [
      'CONSENT_REQUIRED',
      'GUARDIAN_OTP_REQUIRED',
      'GUARDIAN_OTP_INVALID',
      'GUARDIAN_MUST_BE_ADULT',
      'MINOR_ACTION_CHANNEL_BLOCKED',
      'MINOR_BULK_ACTION_BLOCKED',
      'SELF_ACTION_NOT_ALLOWED',
      'INVALID_TARGET_ITEM',
      'INVALID_TARGET_INSTANCE',
      'INVALID_ACTION_EVENT',
    ]) {
      expect(standardFailure(code).status, code).toBe(422);
    }
    expect(standardFailure('ACTION_LIMIT_REACHED')).toEqual({ status: 422, error: 'PAIR_CAP_REACHED' });
    expect(standardFailure('INVALID_ACTION_REQUEST')).toEqual({ status: 422, error: 'REQUIREMENTS_INVALID' });
  });
});
