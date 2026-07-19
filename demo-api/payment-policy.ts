/**
 * Payment requirements are merchant policy and must never be selected by the
 * payer. The client's `accepted` field is informational: the resource server
 * always sends its own canonical requirements to the facilitator.
 */
export function enforceServerPaymentRequirements<T>(
  canonical: T,
  _clientAccepted: unknown,
): T {
  return canonical;
}
