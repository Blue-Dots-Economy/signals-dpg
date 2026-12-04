/**
 * The map provider answered without coordinates it should have (e.g. a Mappls
 * key without the coordinates add-on). A configuration fault, never "not found".
 */
export class GeoConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeoConfigError';
  }
}
