import { z } from 'zod';

/** What the payment service asks the payment gateway (the simulator locally and on the demo). */
export interface PaymentGatewayClient {
  /** The gateway's view of an order. NOT_FOUND: the candidate never reached the gateway. */
  orderStatus(orderId: string): Promise<{
    status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
    gatewayRef?: string;
    amountPaise?: number;
  }>;
  /** Idempotent by refund id. */
  refund(
    refundId: string,
    orderId: string,
    amountPaise: number,
  ): Promise<{ status: 'CONFIRMED' | 'PENDING'; gatewayRefundId: string }>;
  /** The gateway's view of a refund sent earlier. NOT_FOUND: it never arrived (send it again). */
  refundStatus(
    refundId: string,
  ): Promise<{ status: 'CONFIRMED' | 'PENDING' | 'NOT_FOUND'; gatewayRefundId?: string }>;
}

const statusAnswer = z
  .object({
    status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'NOT_FOUND']),
    gatewayRef: z.string().optional(),
    amountPaise: z.number().int().optional(),
  })
  // What was taken decides the charge: a success without an amount is not an answer.
  .refine((a) => a.status !== 'SUCCESS' || a.amountPaise !== undefined, {
    message: 'a SUCCESS answer must carry amountPaise',
  });
const refundAnswer = z.object({
  status: z.enum(['CONFIRMED', 'PENDING']),
  gatewayRefundId: z.string(),
});

/** HTTP client with a hard timeout: a gateway that does not answer is an error, never an outcome (FR-PAY-007). */
export class HttpPaymentGateway implements PaymentGatewayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 5_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async orderStatus(orderId: string) {
    const res = await this.fetchImpl(`${this.baseUrl}/orders/${encodeURIComponent(orderId)}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return { status: 'NOT_FOUND' as const };
    if (!res.ok) throw new Error(`gateway status query answered ${res.status}`);
    return statusAnswer.parse(await res.json());
  }

  async refund(refundId: string, orderId: string, amountPaise: number) {
    const res = await this.fetchImpl(`${this.baseUrl}/refunds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refundId, orderId, amountPaise }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`gateway refund answered ${res.status}`);
    return refundAnswer.parse(await res.json());
  }

  async refundStatus(refundId: string) {
    const res = await this.fetchImpl(`${this.baseUrl}/refunds/${encodeURIComponent(refundId)}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return { status: 'NOT_FOUND' as const };
    if (!res.ok) throw new Error(`gateway refund status answered ${res.status}`);
    return refundAnswer.parse(await res.json());
  }
}
